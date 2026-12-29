const maxCaptionLength = 300
const maxPlanSteps = 80
const maxPlanSnapshots = 40
const maxActiveTools = 250
const maxRecentResults = 1024
const maxStreamedTextLength = 256 * 1024
const planStatuses = new Set(['pending', 'in_progress', 'completed', 'failed', 'skipped'])
const interactiveTools = new Set([
  'ask_user',
  'request_user_input',
  'mcp__od-ask__NewAskUserQuestion',
  'ExitPlanMode',
  'exit_plan',
  'mcp__od-ask__NewExitPlanMode',
  'skill_form'
])
const interactionPrefixes = [
  'execution-protection:',
  'tool-use-consent:',
  'computer-use-app:',
  'file-access:'
]

export function visibleNamiworkFinalAnswer(text) {
  if (typeof text !== 'string') {
    return null
  }
  const tags = /<\/?thinking\s*>/gi
  const startsWithThinking = /^\s*<thinking\s*>/i.test(text)
  let depth = 0
  let offset = 0
  let visible = ''
  for (const tag of text.matchAll(tags)) {
    if (tag[0][1] !== '/') {
      if (depth === 0) {
        visible += text.slice(offset, tag.index)
      }
      depth++
      continue
    }
    depth = Math.max(0, depth - 1)
    if (depth === 0) {
      // A closing tag without an opener still ends a hidden section.
      offset = tag.index + tag[0].length
    }
  }
  if (depth === 0) {
    visible += text.slice(offset).replace(/<\/?thinking\b[^>]*$/i, '')
  }
  return depth > 0 && !visible.trim() ? null : startsWithThinking ? visible.trimStart() : visible
}

function boundedIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null
}

function caption(value) {
  // A public label may not carry the provider's inline reasoning wrapper.
  if (
    typeof value !== 'string' ||
    /<\/?thinking\b|\bbearer\s+\S+|(?:authorization|cookie|token|password|secret|api[_ -]?key)\s*[:=]\s*\S/i.test(
      value
    )
  ) {
    return ''
  }
  return value
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, ' ')
    .trim()
    .slice(0, maxCaptionLength)
}

function boundEvent(record, identity) {
  const { nativeSessionId, runId } = identity ?? {}
  if (
    record?.type !== 'event' ||
    !boundedIdentifier(nativeSessionId) ||
    !boundedIdentifier(runId)
  ) {
    return null
  }
  const payload = record.payload
  const panel = record.event === 'agent' && payload?.stream === 'nami_panel' ? payload.data : null
  if (
    (payload?.sessionId ?? panel?.sessionId) !== nativeSessionId ||
    (payload?.runId ?? panel?.runId) !== runId ||
    (panel?.sessionId != null && panel.sessionId !== nativeSessionId) ||
    (panel?.runId != null && panel.runId !== runId)
  ) {
    return null
  }
  return { payload, panel, scope: JSON.stringify([nativeSessionId, runId]) }
}

function toolArgs(value) {
  // Older direct streams can encode the same args object as a JSON string.
  if (typeof value === 'string' && value.length <= 128 * 1024) {
    try {
      return JSON.parse(value)
    } catch {
      return null
    }
  }
  return typeof value === 'object' ? value : null
}

function toolKind(name) {
  switch (name) {
    case 'Bash':
      return 'execute'
    case 'image_view':
    case 'Read':
      return 'read'
    case 'file_change':
    case 'Edit':
    case 'Write':
      return 'edit'
    default:
      return 'other'
  }
}

function toolCaption(value, command) {
  const text = caption(value)
  if (!text || (typeof command === 'string' && command.trim() && text.includes(caption(command)))) {
    return ''
  }
  const sensitive =
    /(?:password|passphrase|token|secret|authorization|cookie|api[_ -]?key|密码|口令|验证码|\b\w+:\/\/\S+@|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]+|\bcurl\s+-|\s-(?:p|u)\s+\S)/i
  return sensitive.test(text) ? '' : text
}

function displayCommand(value) {
  // Compound commands, scripts and arbitrary arguments can contain credentials or prompt text.
  if (
    typeof value !== 'string' ||
    value.length > maxCaptionLength ||
    toolCaption(value) !== value
  ) {
    return undefined
  }
  if (
    /^(?:pwd|whoami|xcodebuild -version|xcrun simctl list devices(?: available)?|git (?:status|diff|log|show|branch|rev-parse)(?: (?:--?[\w-]+|HEAD))*)$/.test(
      value
    ) ||
    /^(?:ls|cat|wc|head|tail|stat)(?: [ .\w/-]+)?$/.test(value)
  ) {
    return value
  }
  return undefined
}

function toolInput(data, kind, previous) {
  const raw = kind === 'execute' ? toolArgs(data.args)?.command : undefined
  const command = displayCommand(raw) ?? previous?.command
  // Orca derives the visible row from input. Later title updates do not replace its tool name.
  const description =
    toolCaption(data.actionText, raw) ||
    (previous?.description !== 'Bash' && previous?.description) ||
    (data.label !== data.name && toolCaption(data.label, raw)) ||
    (kind === 'execute' && !command ? 'Bash' : '')
  return {
    ...(command && { command }),
    ...(description && { description })
  }
}

export function createNamiworkEventTranslator(emit) {
  const tools = new Map()
  const recentResults = new Set()
  const plans = new Map()
  const publicMessages = new Map()
  let latestScope
  let sentTaskGuide = false
  let finished = false

  function updatePlan(data, scope) {
    const args = toolArgs(data.args)
    if (
      args?.schemaVersion !== 2 ||
      !boundedIdentifier(args.planId) ||
      !Number.isSafeInteger(args.revision) ||
      args.revision < 0 ||
      !Array.isArray(args.steps)
    ) {
      return
    }
    const planId = `namiwork-plan:${JSON.stringify([scope, args.planId])}`
    const previous = plans.get(planId)
    if (previous !== undefined ? previous >= args.revision : plans.size >= maxPlanSnapshots) {
      return
    }
    const entries = args.steps.slice(0, maxPlanSteps).flatMap((step) => {
      const content = caption(step?.text)
      return content && planStatuses.has(step?.status)
        ? [{ content, priority: 'medium', status: step.status }]
        : []
    })
    plans.set(planId, args.revision)
    emit({ sessionUpdate: 'plan_update', plan: { type: 'items', planId, entries } })
  }

  function updateTool(data, scope) {
    if (!data || !['start', 'update', 'result'].includes(data.phase)) {
      return
    }
    if (data.name === 'plan_progress' || data.originalToolName === 'plan_progress') {
      if (data.phase === 'start') {
        updatePlan(data, scope)
      }
      return
    }
    const nativeId = boundedIdentifier(data.subToolCallId) ?? boundedIdentifier(data.toolCallId)
    const candidates = [data.name, data.originalToolName]
    if (
      !nativeId ||
      candidates.some((name) => interactiveTools.has(name)) ||
      interactionPrefixes.some((prefix) => nativeId.startsWith(prefix))
    ) {
      return
    }
    const toolCallId = `namiwork-tool:${JSON.stringify([scope, nativeId])}`
    if (recentResults.has(toolCallId)) {
      return
    }
    let state = tools.get(toolCallId)
    if (!state) {
      if (tools.size >= maxActiveTools) {
        return
      }
      const kind = toolKind(data.originalToolName ?? data.name)
      const title =
        kind === 'execute'
          ? 'Bash'
          : toolCaption(data.label) || toolCaption(data.name) || '纳米 Work 工具'
      const input = toolInput(data, kind)
      state = { title, kind, input }
      tools.set(toolCallId, state)
      emit({
        sessionUpdate: 'tool_call',
        toolCallId,
        title,
        kind,
        status: 'in_progress',
        rawInput: input
      })
    } else if (data.phase !== 'result') {
      const input = toolInput(data, state.kind, state.input)
      if (input.description !== state.input.description || input.command !== state.input.command) {
        state.input = input
        emit({ sessionUpdate: 'tool_call_update', toolCallId, rawInput: input })
      }
    }
    if (data.phase === 'result' && typeof data.isError === 'boolean') {
      // Only in-flight calls consume slots. Deduplicate recent direct/panel echoes separately.
      tools.delete(toolCallId)
      recentResults.add(toolCallId)
      if (recentResults.size > maxRecentResults) {
        recentResults.delete(recentResults.values().next().value)
      }
      // Nami Work uses the same raw envelopes for privacy and approval cards.
      // Only the provider's display label is a bounded public result summary.
      const summary = toolCaption(data.actionText, toolArgs(data.args)?.command)
      const needsDescription = !state.input.description || state.input.description === 'Bash'
      emit({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: data.isError ? 'failed' : 'completed',
        ...(summary && needsDescription && { rawInput: { ...state.input, description: summary } }),
        ...(summary
          ? { content: [{ type: 'content', content: { type: 'text', text: summary } }] }
          : {})
      })
    }
  }

  function sendText(messageId, text) {
    if (text) {
      emit({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } })
    }
  }

  function showTaskGuide(data, scope) {
    // Only the committed, user-facing guide is distinct from mixed reasoning events.
    if (sentTaskGuide || data?.phase !== 'done' || data.persisted !== true) {
      return
    }
    const text = caption(data.text)
    if (!text) {
      return
    }
    sentTaskGuide = true
    emit({
      sessionUpdate: 'agent_thought_chunk',
      messageId: `namiwork-task-guide:${scope}`,
      content: { type: 'text', text: `**纳米 Work 任务思路**\n\n${text}` }
    })
  }

  function streamPanelText(data, scope) {
    const { text, delta } = data ?? {}
    if (
      typeof text !== 'string' ||
      typeof delta !== 'string' ||
      text.length > maxStreamedTextLength ||
      !delta ||
      !text.endsWith(delta) ||
      /<\/?think/i.test(text) ||
      /<\/?t?h?i?n?k?$/i.test(text)
    ) {
      return
    }
    const previous = publicMessages.get(scope) ?? ''
    // The direct panel publishes both the visible append and its snapshot.
    // Only forward a confirmed append, skipping replayed or divergent frames.
    if (text === previous + delta) {
      publicMessages.set(scope, text)
      sendText(`namiwork-answer:${scope}`, delta)
    }
  }

  function accept(record, identity) {
    if (finished) {
      return
    }
    const event = boundEvent(record, identity)
    if (!event) {
      return
    }
    const { payload, panel, scope } = event
    latestScope = scope
    if (record.event !== 'agent') {
      return
    }
    if (payload.stream === 'tool') {
      updateTool(payload.data, scope)
    } else if (panel?.stream === 'tool') {
      updateTool(panel.data, scope)
    } else if (panel?.stream === 'expert_response_guide') {
      showTaskGuide(panel.data, scope)
    } else if (panel?.stream === 'assistant') {
      // Plain chat deltas may retract public content. Orca's append-only chunks
      // cannot render that faithfully, so those messages wait for final text.
      streamPanelText(panel.data, scope)
    }
  }

  function finish({ answer, completed }) {
    if (finished) {
      return
    }
    finished = true
    for (const [toolCallId, state] of tools) {
      emit({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        title: `${state.title}（结果未确认）`,
        status: 'failed'
      })
    }
    if (completed) {
      const text = visibleNamiworkFinalAnswer(answer)
      const previous = publicMessages.get(latestScope) ?? ''
      if (text?.startsWith(previous)) {
        sendText(`namiwork-answer:${latestScope ?? 'final'}`, text.slice(previous.length))
      } else if (text) {
        // Keep the authoritative answer separate if the provider replaced the preview.
        sendText(`namiwork-result:${latestScope ?? 'final'}`, text)
      }
    }
  }

  return { accept, finish }
}
