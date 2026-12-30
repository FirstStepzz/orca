import { execFile, spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'

export const namiworkWorkerReportRule = `### 纳米 Work 的 Orca 回执
纳米 Work 的工具进程无法直接发送上面的 Orca CLI 回执。结束时请在最终答复中写清做了什么、验证结果和遗留问题。请在最后单独一行写 ORCA_WORKER_OUTCOME: succeeded（完成了任务）或 ORCA_WORKER_OUTCOME: failed（未能完成任务）。不要把这一行放在代码块里。Orca 会收到最终答复和你明确标记的结果。仍在执行或等待审批时不要标记完成。`

const runCli = promisify(execFile)

// A managed server can stay on the previous protocol while other chats hold it open.
// Its text is only a lookup key. Verify the entire brief and live owner with that host.
async function verifiedLegacyTask(prompt, env, signal) {
  if (
    !env.ORCA_TERMINAL_HANDLE?.startsWith('structworker_') ||
    !prompt?.startsWith(
      'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\n'
    )
  ) {
    return null
  }
  const match = /--task-id (task_[\da-f]{12}) --dispatch-id (ctx_[\da-f]{12})\b/.exec(prompt)
  if (!match) {
    return null
  }
  const [, taskId, dispatchId] = match
  const cli = env.ORCA_CLI_COMMAND
  async function read(command) {
    const { stdout } = await runCli(
      cli,
      ['orchestration', command, '--dispatch', dispatchId, '--json', '--full'],
      { timeout: 8000, signal }
    )
    const reply = JSON.parse(stdout)
    return reply.ok ? reply.result : null
  }
  try {
    const [brief, state] = await Promise.all([read('brief'), read('worker-show')])
    const dispatch = state?.dispatch
    return brief?.preamble === prompt &&
      brief.dispatchId === dispatchId &&
      brief.taskId === taskId &&
      dispatch?.id === dispatchId &&
      dispatch.taskId === taskId &&
      // The first prompt may arrive before readiness settles. Orca accepts this starting state.
      (dispatch.status === 'dispatched' ||
        (dispatch.status === 'pending' && state.worker?.state === 'starting')) &&
      dispatch.capabilityRevokedAt === null &&
      dispatch.assigneeHandle === env.ORCA_TERMINAL_HANDLE &&
      dispatch.processIncarnation === `structured:${env.ORCA_AGENT_SESSION_ID}`
      ? { cli, taskId, dispatchId }
      : null
  } catch {
    return null
  }
}

export async function namiworkWorkerTask(blocks, env, signal) {
  const cli = env.ORCA_CLI_COMMAND
  if (
    env.ORCA_STRUCTURED_SESSION !== '1' ||
    !env.ORCA_AGENT_SESSION_ID ||
    // A pre-existing chat assigned by --terminal keeps its sealed session identity.
    // Only newly created workers also have a handle. Both must carry the host's task metadata.
    (env.ORCA_TERMINAL_HANDLE === undefined
      ? !env.ORCA_AGENT_SESSION_SPAWN_TOKEN
      : !env.ORCA_TERMINAL_HANDLE.startsWith('structworker_')) ||
    !cli ||
    !isAbsolute(cli)
  ) {
    return null
  }
  const tagged = blocks.find(
    (block) => block.type === 'text' && Object.hasOwn(block._meta ?? {}, 'orca/workerTask')
  )
  if (!tagged) {
    return blocks.length === 1 && blocks[0].type === 'text'
      ? verifiedLegacyTask(blocks[0].text, env, signal)
      : null
  }
  const { taskId, dispatchId } = tagged._meta['orca/workerTask'] ?? {}
  if (
    typeof taskId !== 'string' ||
    !/^task_[\da-f]{12}$/.test(taskId) ||
    typeof dispatchId !== 'string' ||
    !/^ctx_[\da-f]{12}$/.test(dispatchId)
  ) {
    return null
  }
  return { cli, taskId, dispatchId }
}

function isNamiworkFileCard(line) {
  // Native delivery and automatic collection can use different file hosts.
  const card =
    /^!?\[[^\]]*\]\((https:\/\/(?:ns\.chat\.360\.cn|work\.n\.cn\/pcdn)\/[^\s<>[\]]+)\)$/.exec(line)
  if (!card) {
    return false
  }
  const params = new URL(card[1]).searchParams
  return params.get('nm_card') === 'true' && Boolean(params.get('nm_name'))
}

export function splitNamiworkWorkerReport(answer) {
  // agentCollect appends file cards after the assistant's final line. No other prose may follow it.
  const lines = (answer ?? '').trimEnd().split(/\r?\n/)
  let end = lines.length - 1
  while (end >= 0 && (!lines[end].trim() || isNamiworkFileCard(lines[end].trim()))) {
    end--
  }
  const match = /^ORCA_WORKER_OUTCOME: (succeeded|failed)[ \t]*$/.exec(lines[end] ?? '')
  if (!match) {
    return null
  }
  const reportText = lines.slice(0, end).join('\n')
  let fence
  for (const line of reportText.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (marker && !fence) {
      fence = marker[1]
    } else if (marker && marker[1].startsWith(fence) && !marker[2].trim()) {
      fence = undefined
    }
  }
  if (fence || !reportText.trim()) {
    return null
  }
  const cards = lines
    .slice(end + 1)
    .join('\n')
    .trim()
  return { body: [reportText.trim(), cards].filter(Boolean).join('\n\n'), outcome: match[1] }
}

export function sendNamiworkWorkerReport(worker, report, { cwd, signal }) {
  return new Promise((resolve) => {
    // The adapter owns Orca's sealed identity. Core tools run in a shared process outside it.
    const child = spawn(
      worker.cli,
      [
        'orchestration',
        'send',
        '--type',
        'worker_done',
        '--task-id',
        worker.taskId,
        '--dispatch-id',
        worker.dispatchId,
        '--outcome',
        report.outcome,
        '--subject',
        report.outcome === 'succeeded' ? '纳米 Work 已完成任务' : '纳米 Work 未能完成任务',
        '--body-file',
        '-',
        '--json'
      ],
      { cwd, signal, stdio: ['pipe', 'ignore', 'ignore'] }
    )
    child.once('error', () => resolve(false))
    child.once('close', (code) => resolve(code === 0))
    child.stdin.on('error', () => {})
    child.stdin.end(report.body)
  })
}
