import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { visibleNamiworkFinalAnswer } from './namiwork-acp-events.mjs'
import { verifyNamiworkSessionWorkspace } from './namiwork-acp-history-core.mjs'

const execute = promisify(execFile)
const nativeIdPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
const pageLimit = 20
const maxPages = 10
// Bound the JSON we return to the adopting host even for unusually large conversations.
const maxHistoryBytes = 4 * 1024 * 1024
const maxMessageBytes = 128 * 1024
const maxMessages = 1_024

export class NamiworkExistingSessionError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

export function isNamiworkExistingSessionId(value) {
  return typeof value === 'string' && nativeIdPattern.test(value)
}

function identifier(value) {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    ? value
    : undefined
}

function timestamp(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    return undefined
  }
  return value < 10_000_000_000 ? value * 1000 : value
}

function visibleBlock(block, role) {
  if (
    block?.type !== 'text' ||
    typeof block.text !== 'string' ||
    block.omitFromModelContext === true
  ) {
    return ''
  }
  if (role === 'user') {
    return block.text
  }
  return visibleNamiworkFinalAnswer(block.text) ?? ''
}

function providerOption(value) {
  return typeof value === 'string' && /^[a-zA-Z\d_.@/+:-]{1,256}$/.test(value) ? value : undefined
}

export function projectNamiworkHistory(pages) {
  const rows = []
  const seen = new Set()
  let bytes = 0
  let model
  let actualModel
  let effort
  let truncated = pages[0]?.has_more === true && pages.at(-1)?.has_more === true
  // Core returns each page in chronological order but pages themselves newest first.
  for (const page of pages) {
    for (const message of page.messages.toReversed()) {
      if (
        (message?.role !== 'user' && message?.role !== 'assistant') ||
        !Array.isArray(message.content)
      ) {
        continue
      }
      if (message.role === 'user') {
        model ??= providerOption(message.selectedModel)
        effort ??= providerOption(message.effortLevel)
        const supplements = Array.isArray(message.supplements) ? message.supplements : []
        // Compact history folds older steering messages under the original user entry.
        for (const supplement of supplements.toReversed()) {
          if (
            supplement?.targetSessionId &&
            page.session_id &&
            supplement.targetSessionId !== page.session_id
          ) {
            continue
          }
          add(supplement?.id, 'user', supplement?.text, timestamp(supplement?.createdAt))
        }
      } else {
        actualModel ??= providerOption(message.model)
      }
      const text = message.content
        .map((block) => visibleBlock(block, message.role))
        .filter(Boolean)
        .join('\n\n')
      if (!text.trim()) {
        continue
      }
      const at = timestamp(message.timestamp)
      const id =
        identifier(message.steerId) ??
        identifier(message.entryId) ??
        identifier(message.messageId) ??
        createHash('sha256')
          .update(JSON.stringify([message.role, identifier(message.runId), at, text]))
          .digest('hex')
      add(id, message.role, text, at)
    }
  }
  return {
    messages: rows.toReversed(),
    historyTruncated: truncated,
    ...((model ?? actualModel) && { model: model ?? actualModel }),
    ...(effort && { effort })
  }

  function add(id, role, text, at) {
    if (!identifier(id) || typeof text !== 'string' || !text.trim() || seen.has(id)) {
      return
    }
    const row = { id, role, text, ...(at ? { at } : {}) }
    const size = Buffer.byteLength(JSON.stringify(row)) + 1
    if (rows.length >= maxMessages || size > maxMessageBytes || size + bytes > maxHistoryBytes) {
      truncated = true
      return
    }
    bytes += size
    seen.add(id)
    rows.push(row)
  }
}

async function readPage(cli, nativeId, cwd, signal, cursor, limit) {
  try {
    const args = ['sessions', 'history', '--limit', String(limit), '--json']
    if (cursor) {
      args.push('--cursor', cursor)
    }
    const { stdout } = await execute(cli, [...args, '--', nativeId], {
      cwd,
      signal,
      timeout: 8_000,
      maxBuffer: 16 * 1024 * 1024
    })
    const page = JSON.parse(stdout)
    if (
      page?.session_id !== nativeId ||
      !Array.isArray(page.messages) ||
      !Array.isArray(page.active_run_ids) ||
      !page.active_run_ids.every(identifier) ||
      typeof page.has_more !== 'boolean' ||
      (page.has_more &&
        (typeof page.next_cursor !== 'string' ||
          !page.next_cursor ||
          page.next_cursor.length > 4096))
    ) {
      throw new NamiworkExistingSessionError('history_unverified')
    }
    if (page.active_run_ids.length) {
      throw new NamiworkExistingSessionError('session_active')
    }
    return page
  } catch (error) {
    // Wall-clock limits, stderr and raw output must not reach Orca logs or the caller.
    throw error instanceof NamiworkExistingSessionError
      ? error
      : new NamiworkExistingSessionError('history_unverified')
  }
}

export async function readNamiworkExistingSession(
  cli,
  nativeId,
  { cwd, forResume = false, signal } = {}
) {
  if (!isNamiworkExistingSessionId(nativeId) || typeof cwd !== 'string' || !isAbsolute(cwd)) {
    throw new NamiworkExistingSessionError('invalid_session_or_workspace')
  }
  const deadline = AbortSignal.timeout(30_000)
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline
  if (!(await verifyNamiworkSessionWorkspace(nativeId, cwd, signal))) {
    throw new NamiworkExistingSessionError('workspace_unverified')
  }
  const pages = []
  const seenCursors = new Set()
  let cursor
  for (let index = 0; index < (forResume ? 1 : maxPages); index++) {
    const page = await readPage(cli, nativeId, cwd, signal, cursor, forResume ? 1 : pageLimit)
    pages.push(page)
    if (!page.has_more) {
      break
    }
    cursor = page.next_cursor
    if (seenCursors.has(cursor)) {
      throw new NamiworkExistingSessionError('history_unverified')
    }
    seenCursors.add(cursor)
  }
  if (!forResume && pages.length > 1) {
    await readPage(cli, nativeId, cwd, signal, undefined, 1)
  }
  return { nativeId, cwd, activeRunIds: [], ...projectNamiworkHistory(pages) }
}
