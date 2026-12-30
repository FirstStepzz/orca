import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'

export const namiworkWorkerReportRule = `### 纳米 Work 的 Orca 回执
纳米 Work 的工具进程无法直接发送上面的 Orca CLI 回执。结束时请在最终答复中写清做了什么、验证结果和遗留问题。请在最后单独一行写 ORCA_WORKER_OUTCOME: succeeded（完成了任务）或 ORCA_WORKER_OUTCOME: failed（未能完成任务）。不要把这一行放在代码块里。Orca 会收到最终答复和你明确标记的结果。仍在执行或等待审批时不要标记完成。`

export function namiworkWorkerTask(blocks, env) {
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
  const { taskId, dispatchId } =
    blocks.find((block) => block.type === 'text' && block._meta?.['orca/workerTask'])?._meta[
      'orca/workerTask'
    ] ?? {}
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
  const card = /^!?\[[^\]]*\]\((https:\/\/ns\.chat\.360\.cn\/[^\s<>[\]]+)\)$/.exec(line)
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
