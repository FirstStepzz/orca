import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'

// Electron's Node mode is only for this adapter. Let the native CLI start its own processes normally.
delete process.env.ELECTRON_RUN_AS_NODE

const version = '0.2.0'
const cancelWaitMs = 6_000
const modelProbeTimeoutMs = 5_000
const sessions = new Map()
const defaultCli = join(homedir(), '.local', 'bin', 'namiwork')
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

function sendAnswer(sessionId, text) {
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
    }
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
  const detected = [...labels].map(([id, label]) => ({
    id,
    label,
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

function modelConfigOptions(session) {
  return [
    {
      id: 'model',
      category: 'model',
      name: 'Model',
      type: 'select',
      currentValue: session.model,
      options: session.modelOptions
    }
  ]
}

function selectModel(session, value) {
  if (!session.modelOptions.some((option) => option.value === value)) {
    return false
  }
  session.model = value
  session.selectedModel = value === 'default' ? undefined : value
  return true
}

function visibleFinalAnswer(text) {
  const opening = '<thinking>'
  const closing = '</thinking>'
  let answer = text
  while (answer.trimStart().startsWith(opening)) {
    const preface = answer.trimStart()
    const end = preface.indexOf(closing, opening.length)
    if (end === -1) {
      return null
    }
    answer = preface.slice(end + closing.length).trimStart()
  }
  return answer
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
  cancelNativeRun(turn)
  turn.cancelTimer = setTimeout(() => turn.child.kill('SIGTERM'), cancelWaitMs)
  turn.cancelTimer.unref()
}

function consumeCliRecord(session, turn, record) {
  if (record?.type === 'result') {
    turn.exitCode = record.exit_code
    return
  }
  const payload = record?.payload
  if (record?.type === 'res' && record.ok === true) {
    if (typeof payload?.sessionId === 'string' && typeof payload.runId === 'string') {
      turn.nativeSessionId = payload.sessionId
      turn.runId = payload.runId
      session.nativeId = payload.sessionId
      if (turn.cancelled) {
        cancelNativeRun(turn)
      }
    }
    return
  }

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
    turn.answer = visibleFinalAnswer(
      message.content
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n\n')
    )
  }
}

function runPrompt(id, sessionId, session, cli, prompt, instructions) {
  const nativeScope = session.nativeId
    ? ['--session', session.nativeId]
    : ['--new', '--workspace', session.cwd]
  const task =
    !session.nativeId && instructions ? `${instructions}\n\n【当前任务】\n${prompt}` : prompt
  // An explicit choice applies on both new and continued turns. Otherwise
  // leave model selection to the native CLI and its existing defaults.
  const modelArgs = session.selectedModel ? [`--model=${session.selectedModel}`] : []
  const child = spawn(cli, ['chat', ...nativeScope, ...modelArgs, '--json', '--', task], {
    cwd: session.cwd,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const turn = { child, cli, cwd: session.cwd }
  session.turn = turn
  child.stderr.resume()
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    consumeCliRecord(session, turn, json(line))
  })
  child.once('error', (failure) => {
    turn.spawnError = failure.code
  })
  child.once('close', (code) => {
    clearTimeout(turn.cancelTimer)
    session.turn = undefined
    if (turn.cancelled) {
      if (!['cancelled', 'canceled', 'aborted'].includes(turn.terminalReason)) {
        sendAnswer(sessionId, 'Orca 已停止等待。请在纳米 Work 中确认原任务的状态。')
      }
      result(id, { stopReason: 'cancelled' })
    } else if (turn.exitCode === 6 || code === 6) {
      sendAnswer(
        sessionId,
        '纳米 Work 正在等待补充信息或审批。请到纳米 Work 桌面应用处理这条任务。'
      )
      result(id, { stopReason: 'end_turn' })
    } else if (turn.spawnError === 'ENOENT') {
      error(id, -32603, '找不到纳米 Work CLI。请确认纳米 Work 的命令行工具已安装。')
    } else if (turn.spawnError === 'E2BIG') {
      error(id, -32602, '本轮消息超过纳米 Work 命令行可接收的长度。请缩短后重试。')
    } else if (code !== 0 || turn.exitCode !== 0 || turn.terminalReason !== 'completed') {
      error(id, -32603, '纳米 Work 未完成本轮任务。请确认桌面应用已打开并登录，再查看任务状态。')
    } else if (turn.answer === null) {
      error(id, -32603, '纳米 Work 的本轮回复没有完整的可显示正文。请在纳米 Work 查看任务结果。')
    } else if (!turn.answer?.trim()) {
      error(id, -32603, '纳米 Work 已结束本轮，但未返回可显示的文本。请在纳米 Work 查看任务结果。')
    } else {
      sendAnswer(sessionId, turn.answer)
      result(id, { stopReason: 'end_turn' })
    }
  })
}

async function openSession(params, getModels) {
  const cwd = params?.cwd
  if (
    typeof cwd !== 'string' ||
    !isAbsolute(cwd) ||
    !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()
  ) {
    return null
  }
  const models = await getModels()
  const sessionId = randomUUID()
  const session = { cwd, model: models.defaultId, modelOptions: models.options }
  if (Array.isArray(params.configOptions)) {
    for (const option of params.configOptions) {
      if (option?.configId === 'model' && (option.type === undefined || option.type === 'select')) {
        selectModel(session, option.value)
      }
    }
  }
  sessions.set(sessionId, session)
  return { sessionId, configOptions: modelConfigOptions(session) }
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
    const { detected } = await getModels()
    result(id, {
      protocolVersion: 1,
      agentInfo: { name: 'namiwork', title: '纳米 Work', version },
      agentCapabilities: { loadSession: false },
      authMethods: [],
      // Orca model discovery reads this without opening a native conversation.
      ...(detected.length > 0 ? { _meta: { namiworkModels: detected } } : {})
    })
  } else if (method === 'session/new') {
    const opened = await openSession(params, getModels)
    if (opened) {
      result(id, opened)
    } else {
      error(id, -32602, '纳米 Work 需要一个存在的本地工作目录。')
    }
  } else if (method === 'session/set_config_option') {
    const session = sessions.get(params?.sessionId)
    if (!session || params.configId !== 'model' || !selectModel(session, params.value)) {
      error(id, -32602, '所选模型在当前纳米 Work 会话中不可用。')
    } else {
      result(id, { configOptions: modelConfigOptions(session) })
    }
  } else if (method === 'session/prompt') {
    const sessionId = params?.sessionId
    const session = sessions.get(sessionId)
    const blocks = params?.prompt
    if (
      !session ||
      !Array.isArray(blocks) ||
      blocks.some((block) => block?.type !== 'text' || typeof block.text !== 'string')
    ) {
      error(id, -32602, '请在当前纳米 Work 会话发送纯文本消息。')
    } else if (session.turn) {
      error(id, -32603, '纳米 Work 正在处理本会话的上一条消息。')
    } else {
      const prompt = blocks.map((block) => block.text).join('\n\n')
      if (prompt.trim()) {
        runPrompt(id, sessionId, session, cli, prompt, instructions)
      } else {
        error(id, -32602, '请提供要交给纳米 Work 的任务。')
      }
    }
  } else {
    error(id, -32601, '纳米 Work 适配器尚未支持该方法。')
  }
}

const { values } = parseArgs({
  options: { 'instructions-file': { type: 'string' }, version: { type: 'boolean' } }
})
if (values.version) {
  process.stdout.write(`namiwork-acp ${version}\n`)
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
