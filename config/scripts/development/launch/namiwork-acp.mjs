import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import {
  createNamiworkEventTranslator,
  visibleNamiworkFinalAnswer
} from './namiwork-acp-events.mjs'
import {
  NamiworkExistingSessionError,
  readNamiworkExistingSession
} from './namiwork-acp-history.mjs'
import { isPromptBlock, writePromptImages } from './namiwork-acp-images.mjs'
import { answerNamiWorkRequest, readNamiWorkRequest } from './namiwork-acp-requests.mjs'
import { namiworkSessionStore, openNamiworkSession } from './namiwork-acp-sessions.mjs'
import { steerNamiworkSession, supportsNamiworkSteering } from './namiwork-acp-steering.mjs'
import {
  namiworkWorkerReportRule,
  namiworkWorkerTask,
  sendNamiworkWorkerReport,
  splitNamiworkWorkerReport
} from './namiwork-acp-worker-report.mjs'

// Electron's Node mode is only for this adapter. Let the native CLI start its own processes normally.
delete process.env.ELECTRON_RUN_AS_NODE

const version = '0.4.8'
const cancelWaitMs = 6_000
const modelProbeTimeoutMs = 5_000
const sessions = new Map()
const sessionStore = namiworkSessionStore(process.env.ORCA_NAMIWORK_STATE)
const defaultCli = join(homedir(), '.local', 'bin', 'namiwork')
// These are Nami Work's turn options. Core maps them to the active engine's own levels.
const effortOptions = [
  { value: 'default', name: 'Default' },
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
  { value: 'xhigh', name: 'Extra High' },
  { value: 'max', name: 'Max' }
]
const modeOptions = [
  { value: 'default', name: 'Default' },
  { value: 'standard', name: 'Standard' },
  { value: 'plan', name: 'Plan' },
  { value: 'goal', name: 'Goal' }
]
const pendingClientRequests = new Map()
let connected = true

function findCli() {
  if (process.env.NAMIWORK_CLI) {
    return process.env.NAMIWORK_CLI
  }
  try {
    accessSync(defaultCli, constants.X_OK)
    return defaultCli
  } catch {
    return 'namiwork'
  }
}

function send(message) {
  if (connected) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }
}

function result(id, value) {
  send({ id, result: value })
}

function error(id, code, message) {
  send({ id, error: { code, message } })
}

function sendUpdate(sessionId, update) {
  send({
    method: 'session/update',
    params: { sessionId, update }
  })
}

function sendAnswer(sessionId, text) {
  sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
}

function askClient(method, params, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const id = randomUUID()
    const clean = () => {
      pendingClientRequests.delete(id)
      signal.removeEventListener('abort', abort)
    }
    const abort = () => {
      clean()
      send({ method: '$/cancel_request', params: { id } })
      reject(signal.reason)
    }
    pendingClientRequests.set(id, (reply) => {
      clean()
      if (reply.error) {
        reject(new Error('Orca could not present the Nami Work request'))
      } else {
        resolve(reply.result)
      }
    })
    signal.addEventListener('abort', abort, { once: true })
    send({ id, method, params })
  })
}

function json(line) {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

function readNativeModels(cli, args) {
  return new Promise((resolve) => {
    execFile(
      cli,
      ['models', ...args, '--json'],
      { timeout: modelProbeTimeoutMs },
      (failure, out) => {
        resolve(failure ? null : json(out))
      }
    )
  })
}

async function discoverModels(cli) {
  const [catalog, cliDefault] = await Promise.all([
    readNativeModels(cli, ['list', '--agent', 'namiwork']),
    readNativeModels(cli, ['cli-default'])
  ])
  const labels = new Map()
  for (const row of Array.isArray(catalog?.models) ? catalog.models : []) {
    if (typeof row?.id === 'string' && row.id.trim() && !row.id.includes('\0')) {
      const name = typeof row.name === 'string' ? row.name.trim() : ''
      labels.set(row.id, name || row.id)
    }
  }
  const defaultId = labels.has(cliDefault?.model) ? cliDefault.model : 'default'
  // The picker before the first prompt and the live ACP session share one set of choices.
  const efforts = effortOptions.map(({ value, name }) => ({ value, label: name }))
  const detected = [...labels].map(([id, label]) => ({
    id,
    label,
    efforts,
    defaultEffort: 'default',
    ...(id === defaultId ? { isDefault: true } : {})
  }))
  if (defaultId === 'default' && !labels.has(defaultId)) {
    labels.set(defaultId, '纳米 Work 默认')
  }
  if (detected.length === 0) {
    labels.set('auto', 'Auto')
  }
  return {
    detected,
    defaultId,
    options: [...labels].map(([value, name]) => ({ value, name }))
  }
}

function configOptions(session) {
  return [
    {
      id: 'model',
      category: 'model',
      name: 'Model',
      type: 'select',
      currentValue: session.selections.model ?? session.defaultModel,
      options: session.modelOptions
    },
    {
      id: 'effort',
      category: 'thought_level',
      name: 'Reasoning effort',
      type: 'select',
      currentValue: session.selections.effort ?? 'default',
      options: effortOptions
    },
    {
      id: 'mode',
      category: 'mode',
      name: 'Mode',
      type: 'select',
      currentValue: session.selections.mode ?? 'default',
      options: modeOptions
    }
  ]
}

function setOption(session, configId, value) {
  const option = configOptions(session).find((entry) => entry.id === configId)
  if (!option?.options.some((choice) => choice.value === value)) {
    return false
  }
  session.selections[configId] = value
  return true
}

function cancelNativeRun(turn) {
  if (turn.cancelSent || !turn.runId || !turn.nativeSessionId || turn.terminalReason) {
    return
  }
  turn.cancelSent = true
  // Stopping the CLI alone cannot confirm that its Core task was cancelled.
  execFile(
    turn.cli,
    ['sessions', 'cancel-run', '--run-id', turn.runId, '--', turn.nativeSessionId],
    { cwd: turn.cwd, timeout: cancelWaitMs },
    () => {}
  )
}

function cancelTurn(turn) {
  if (turn.cancelled) {
    return
  }
  turn.cancelled = true
  turn.controller.abort()
  cancelNativeRun(turn)
  if (turn.child) {
    const child = turn.child
    turn.cancelTimer = setTimeout(() => child.kill('SIGTERM'), cancelWaitMs)
    turn.cancelTimer.unref()
  }
}

function consumeCliRecord(session, turn, attempt, record) {
  if (record?.type === 'result') {
    attempt.exitCode = record.exit_code
    return
  }
  const payload = record?.payload
  if (record?.type === 'res' && record.ok === true) {
    if (
      typeof payload?.sessionId === 'string' &&
      typeof payload.runId === 'string' &&
      (!session.nativeId || payload.sessionId === session.nativeId)
    ) {
      turn.nativeSessionId = payload.sessionId
      turn.runId = payload.runId
      if (typeof payload.sessionKey === 'string' && payload.sessionKey.trim()) {
        turn.sessionKey = payload.sessionKey
        turn.nativeRunReady.resolve()
      }
      if (session.nativeId !== payload.sessionId) {
        session.nativeId = payload.sessionId
        try {
          sessionStore?.write(session.id, session)
        } catch {
          turn.resumeSaveFailed = true
        }
      }
      if (turn.cancelled) {
        cancelNativeRun(turn)
      }
    }
    return
  }

  const request = readNamiWorkRequest(record)
  if (request && request.sessionId === turn.nativeSessionId && request.runId === turn.runId) {
    attempt.pending = request
  }
  turn.events.accept(record, turn)

  // Nami Work deltas are cumulative snapshots. Only the terminal assistant
  // message has authoritative text, and it can still contain a thinking preface.
  if (record?.type !== 'event' || record.event !== 'chat' || payload?.runTerminal !== true) {
    return
  }
  if (payload.runId !== turn.runId || payload.sessionId !== turn.nativeSessionId) {
    return
  }
  turn.terminalReason = payload.terminalReason
  const message = payload.message
  if (message?.role === 'assistant' && Array.isArray(message.content)) {
    attempt.answer = visibleNamiworkFinalAnswer(
      message.content
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n\n')
    )
  }
}

function runCliAttempt(args, session, turn) {
  return new Promise((resolve) => {
    const attempt = {}
    const child = spawn(turn.cli, ['chat', ...args], {
      cwd: turn.cwd,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    turn.child = child
    child.stderr.resume()
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
      consumeCliRecord(session, turn, attempt, json(line))
    })
    child.once('error', (failure) => {
      attempt.spawnError = failure.code
    })
    child.once('close', (code) => {
      clearTimeout(turn.cancelTimer)
      turn.child = undefined
      resolve({ ...attempt, code })
    })
  })
}

function nativeSessionIsReadable(turn, nativeId) {
  return new Promise((resolve) => {
    execFile(
      turn.cli,
      ['sessions', 'history', '--limit', '1', '--json', '--', nativeId],
      { cwd: turn.cwd, signal: turn.controller.signal, timeout: 8000 },
      (failure, stdout) => resolve(!failure && json(stdout)?.session_id === nativeId)
    )
  })
}

async function finishNativeTurn(args, session, turn) {
  const answered = new Set()
  let attempt = await runCliAttempt(args, session, turn)
  while (!turn.cancelled && (attempt.exitCode === 6 || attempt.code === 6) && attempt.pending) {
    const { pending } = attempt
    // Core can emit a pending request before sessions.resolve can find its session.
    // A reply would fail before submission. Keep that native request available in the desktop.
    if (
      answered.has(pending.requestId) ||
      !(await nativeSessionIsReadable(turn, pending.sessionId))
    ) {
      break
    }
    let answer
    try {
      answer = await answerNamiWorkRequest(pending, session.id, askClient, turn.controller.signal)
    } catch {
      // Older hosts may refuse an elicitation. The native task stays available in its desktop app.
      break
    }
    if (answer.status === 'cancelled') {
      cancelTurn(turn)
    }
    if (turn.cancelled || answer.status !== 'answered') {
      break
    }
    answered.add(pending.requestId)
    turn.terminalReason = undefined
    attempt = await runCliAttempt([...answer.args, '--json'], session, turn)
    if (!turn.cancelled && (attempt.code !== 0 || attempt.exitCode !== 0) && !attempt.pending) {
      return { ...attempt, answerUnconfirmed: true }
    }
  }
  return attempt
}

async function runPrompt(id, sessionId, session, cli, prompt, instructions, blocks) {
  const nativeScope = session.nativeId
    ? [session.adopted ? '--resume' : '--session', session.nativeId]
    : ['--new', '--workspace', session.cwd]
  // Replay explicit choices on --session too. A literal "default" resets a saved CLI preference.
  const options = Object.entries(session.selections).map(([key, value]) => `--${key}=${value}`)
  const { files, cleanup } = writePromptImages(blocks.filter((block) => block.type === 'image'))
  const turn = {
    cli,
    cwd: session.cwd,
    controller: new AbortController(),
    nativeRunReady: Promise.withResolvers(),
    steering: new Map(),
    events: createNamiworkEventTranslator((update) => sendUpdate(sessionId, update))
  }
  session.turn = turn
  try {
    const worker = await namiworkWorkerTask(blocks, process.env, turn.controller.signal)
    if (turn.cancelled) {
      result(id, { stopReason: 'cancelled' })
      return
    }
    const message = worker ? `${prompt}\n\n${namiworkWorkerReportRule}` : prompt
    const task =
      !session.nativeId && instructions ? `${instructions}\n\n【当前任务】\n${message}` : message
    if (session.adopted) {
      // The original Core may have switched accounts or started a turn outside Orca.
      const verified = await readNamiworkExistingSession(cli, session.nativeId, {
        cwd: session.cwd,
        forResume: true,
        signal: turn.controller.signal
      }).catch(() => null)
      if (turn.cancelled) {
        result(id, { stopReason: 'cancelled' })
        return
      }
      if (!verified) {
        error(id, -32603, '无法确认原对话仍属于当前账号和工作区，或原对话已有任务在运行。')
        return
      }
    } else if (session.needsNativeVerification) {
      const readable = await nativeSessionIsReadable(turn, session.nativeId)
      if (turn.cancelled) {
        result(id, { stopReason: 'cancelled' })
        return
      }
      if (!readable) {
        error(id, -32603, '当前纳米 Work 账号无法读取原对话，请检查桌面应用和账号后再续聊。')
        return
      }
      // An explicit --session can create an absent id. Only resume a proven existing conversation.
      session.needsNativeVerification = false
    }
    const attachments = files.flatMap((file) => ['--file', file])
    const args = [...nativeScope, ...options, ...attachments, '--json', '--', task]
    const { code, exitCode, spawnError, answer, answerUnconfirmed } = await finishNativeTurn(
      args,
      session,
      turn
    )
    const completed =
      !turn.cancelled && code === 0 && exitCode === 0 && turn.terminalReason === 'completed'
    const report = completed && worker ? splitNamiworkWorkerReport(answer) : null
    turn.events.finish({ answer, completed })
    if (turn.cancelled) {
      if (!['cancelled', 'canceled', 'aborted'].includes(turn.terminalReason)) {
        sendAnswer(sessionId, 'Orca 已停止等待。请在纳米 Work 中确认原任务的状态。')
      }
      result(id, { stopReason: 'cancelled' })
    } else if (answerUnconfirmed || exitCode === 6 || code === 6) {
      sendAnswer(
        sessionId,
        answerUnconfirmed
          ? '未能确认纳米 Work 收到了你的决定。请在纳米 Work 桌面应用查看原任务。'
          : '这条请求需要在纳米 Work 桌面应用的原任务中继续处理。'
      )
      result(id, { stopReason: 'end_turn' })
    } else if (spawnError === 'ENOENT') {
      error(id, -32603, '找不到纳米 Work CLI。请确认纳米 Work 的命令行工具已安装。')
    } else if (spawnError === 'E2BIG') {
      error(id, -32602, '本轮消息超过纳米 Work 命令行可接收的长度。请缩短后重试。')
    } else if (!completed) {
      error(id, -32603, '纳米 Work 未完成本轮任务。请确认桌面应用已打开并登录，再查看任务状态。')
    } else if (!answer?.trim()) {
      error(id, -32603, '纳米 Work 已结束本轮，但未返回可显示的文本。请在纳米 Work 查看任务结果。')
    } else {
      if (
        worker &&
        (!report ||
          !(await sendNamiworkWorkerReport(worker, report, {
            cwd: turn.cwd,
            signal: turn.controller.signal
          })))
      ) {
        sendAnswer(sessionId, '\n\nOrca 未确认收到工作者回执。派发状态请以工作台显示为准。')
      }
      if (turn.cancelled) {
        result(id, { stopReason: 'cancelled' })
        return
      }
      if (turn.resumeSaveFailed) {
        sendAnswer(
          sessionId,
          '\n\n本轮已完成，但无法保存续聊信息。重新打开 Orca 后请在纳米 Work 中继续原任务。'
        )
      }
      result(id, { stopReason: 'end_turn' })
    }
  } finally {
    turn.nativeRunReady.resolve()
    cleanup()
    clearTimeout(turn.cancelTimer)
    session.turn = undefined
  }
}

async function handleMessage(request, cli, instructions, getModels) {
  const { id, method, params } = request
  if (method === 'session/cancel') {
    const turn = sessions.get(params?.sessionId)?.turn
    if (turn) {
      cancelTurn(turn)
    }
    if (id !== undefined) {
      result(id, {})
    }
    return
  }
  if (id === undefined) {
    return
  }
  if (method === 'initialize') {
    const [{ detected }, steering] = await Promise.all([getModels(), supportsNamiworkSteering()])
    result(id, {
      protocolVersion: 1,
      agentInfo: { name: 'namiwork', title: '纳米 Work', version },
      agentCapabilities: {
        promptCapabilities: { image: true },
        ...(sessionStore ? { sessionCapabilities: { resume: {} } } : {})
      },
      authMethods: [],
      // Orca model discovery reads this without opening a native conversation.
      _meta: { namiworkModels: detected, ...(steering ? { steering: { supported: true } } : {}) }
    })
  } else if (method === '_session/steering') {
    const outcome = await steerNamiworkSession(sessions.get(params?.sessionId), params ?? {})
    result(id, { outcome })
  } else if (method === 'session/new' || method === 'session/resume') {
    const resume = method === 'session/resume'
    const opened = await openNamiworkSession({
      params,
      getModels,
      resume,
      cli,
      sessions,
      sessionStore,
      setOption
    })
    if (opened?.missingSession) {
      error(id, -32002, '找不到这条纳米 Work 对话的续聊记录。')
    } else if (opened?.invalidOption) {
      error(id, -32602, '纳米 Work 不支持所选的会话选项。')
    } else if (opened?.activeSession || opened?.unverifiedSession) {
      error(id, -32603, '无法确认原对话属于当前账号和工作区，或原对话已有任务在运行。')
    } else if (opened) {
      result(id, {
        ...(!resume && { sessionId: opened.sessionId }),
        configOptions: configOptions(opened.session)
      })
    } else {
      error(id, -32602, '纳米 Work 需要一个存在的本地工作目录。')
    }
  } else if (method === 'session/set_config_option') {
    const session = sessions.get(params?.sessionId)
    if (!session) {
      error(id, -32602, '纳米 Work 不支持所选的会话选项。')
    } else {
      const updated = { ...session, selections: { ...session.selections } }
      if (!setOption(updated, params.configId, params.value)) {
        error(id, -32602, '纳米 Work 不支持所选的会话选项。')
      } else {
        sessionStore?.write(session.id, updated)
        session.selections = updated.selections
        result(id, { configOptions: configOptions(session) })
      }
    }
  } else if (method === 'session/prompt') {
    const sessionId = params?.sessionId
    const session = sessions.get(sessionId)
    const blocks = params?.prompt
    if (!session || !Array.isArray(blocks) || blocks.some((block) => !isPromptBlock(block))) {
      error(id, -32602, '请在当前纳米 Work 会话发送文本或支持的图片。')
    } else if (session.turn) {
      error(id, -32603, '纳米 Work 正在处理本会话的上一条消息。')
    } else {
      const prompt = blocks
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n\n')
      if (prompt.trim()) {
        await runPrompt(id, sessionId, session, cli, prompt, instructions, blocks)
      } else {
        error(id, -32602, '请提供要交给纳米 Work 的任务。')
      }
    }
  } else {
    error(id, -32601, '纳米 Work 适配器尚未支持该方法。')
  }
}

const { values } = parseArgs({
  options: {
    'instructions-file': { type: 'string' },
    'existing-session': { type: 'string' },
    workspace: { type: 'string' },
    version: { type: 'boolean' }
  }
})
if (values.version) {
  process.stdout.write(`namiwork-acp ${version}\n`)
} else if (values['existing-session'] !== undefined || values.workspace !== undefined) {
  try {
    const existing = await readNamiworkExistingSession(findCli(), values['existing-session'], {
      cwd: values.workspace
    })
    process.stdout.write(`${JSON.stringify(existing)}\n`)
  } catch (error) {
    const code = error instanceof NamiworkExistingSessionError ? error.code : 'history_unverified'
    process.stderr.write(`${code}\n`)
    process.exitCode = 1
  }
} else {
  const cli = findCli()
  let modelCatalog
  const getModels = () => (modelCatalog ??= discoverModels(cli))
  const instructions = values['instructions-file']
    ? readFileSync(values['instructions-file'], 'utf8').trim()
    : ''
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  input.on('line', (line) => {
    const request = json(line)
    if (request?.jsonrpc === '2.0' && request.method === undefined) {
      pendingClientRequests.get(request.id)?.(request)
      return
    }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      error(request?.id ?? null, -32600, '无效的 ACP 请求。')
      return
    }
    void handleMessage(request, cli, instructions, getModels).catch(() => {
      error(request.id ?? null, -32603, '纳米 Work 适配器处理请求失败。')
    })
  })
  input.on('close', () => {
    connected = false
    for (const { turn } of sessions.values()) {
      if (turn) {
        cancelTurn(turn)
      }
    }
  })
  process.stdout.on('error', () => {
    input.close()
    process.stdin.pause()
  })
}
