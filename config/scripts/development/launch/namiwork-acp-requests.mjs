// The CLI projects only Core-verified pending cards. Raw tool starts cannot authorize an answer.
const maxQuestions = 4
const maxChoices = 64
const maxCardBytes = 128 * 1024
const maxChoiceBytes = 1024
const allowOnce = 'allow_once'
const deny = 'deny'

function isText(value, byteLimit = maxCardBytes) {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    !value.includes('\0') &&
    Buffer.byteLength(value, 'utf8') <= byteLimit
  )
}

function isId(value) {
  return isText(value, 1024) && value === value.trim() && !value.startsWith('-')
}

function readQuestions(questions) {
  if (!Array.isArray(questions) || questions.length === 0 || questions.length > maxQuestions) {
    return undefined
  }
  for (const [index, question] of questions.entries()) {
    const { header, text, multi_select: multiSelect, options } = question ?? {}
    if (
      question?.question !== index + 1 ||
      !isText(header, maxChoiceBytes) ||
      !isText(text) ||
      typeof multiSelect !== 'boolean' ||
      !Array.isArray(options) ||
      options.length === 0 ||
      options.length > maxChoices ||
      options.some(
        (option) =>
          !isText(option?.label, maxChoiceBytes) || typeof option?.requires_input !== 'boolean'
      ) ||
      new Set(options.map((option) => option.label)).size !== options.length ||
      options.filter((option) => option.requires_input).length > 1
    ) {
      return undefined
    }
  }
  return questions
}

export function readNamiWorkRequest(record) {
  if (
    record?.type !== 'event' ||
    record.event !== 'interaction.required' ||
    record.status !== 'waiting_for_answer'
  ) {
    return undefined
  }
  const { session_id: sessionId, run_id: runId, request_id: requestId, kind } = record.payload ?? {}
  if (![sessionId, runId, requestId].every(isId)) {
    return undefined
  }
  const identity = { sessionId, runId, requestId, kind }
  const payload = record.payload
  if (kind === 'ask') {
    const questions = readQuestions(payload.questions)
    return questions ? { ...identity, questions } : undefined
  }
  if (kind === 'plan') {
    const { plan, decisions } = payload
    return isText(plan) &&
      Array.isArray(decisions) &&
      decisions.length === 2 &&
      decisions.includes('approve') &&
      decisions.includes('revise')
      ? { ...identity, plan }
      : undefined
  }
  if (kind === 'execution_protection') {
    const { question, description, options } = payload
    const fileRequest = /^execution-protection:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(
      requestId
    )
    if (
      fileRequest &&
      isText(question) &&
      isText(description) &&
      Array.isArray(options) &&
      options.length > 0 &&
      options.length <= 2 &&
      options.every(
        (option) =>
          isText(option?.label, maxChoiceBytes) &&
          (option?.value === allowOnce || option?.value === deny)
      ) &&
      new Set(options.map((option) => option.value)).size === options.length
    ) {
      return { ...identity, question, description, options }
    }
  }
  return undefined
}

const cancelled = { status: 'cancelled' }
const unsupported = { status: 'unsupported' }

function nativeAnswer(request, option, value) {
  return {
    status: 'answered',
    args: [
      '--resume',
      request.sessionId,
      '--run-id',
      request.runId,
      '--request-id',
      request.requestId,
      // An option label beginning with a dash remains an answer rather than a CLI flag.
      `${option}=${value}`
    ]
  }
}

function nativeJsonAnswer(request, body) {
  return nativeAnswer(request, '--answer-json', JSON.stringify(body))
}

function questionField(question) {
  const choices = new Map()
  let custom
  for (const [index, option] of question.options.entries()) {
    if (option.requires_input) {
      custom = option.label
    } else {
      choices.set(`choice-${index + 1}`, option.label)
    }
  }
  const title = question.header
  const description = custom ? `${question.text}\n\n自定义选项：${custom}` : question.text
  const property = { title, description }
  const other = choices.size > 0 && custom !== undefined
  if (choices.size === 0) {
    return { property: { ...property, type: 'string', minLength: 1 }, choices, custom, other }
  }
  const options = [...choices].map(([id, label]) => ({ const: id, title: label }))
  if (other) {
    options.push({ const: 'other', title: custom })
  }
  return {
    property: question.multi_select
      ? { ...property, type: 'array', items: { type: 'string', anyOf: options } }
      : { ...property, type: 'string', oneOf: options },
    choices,
    custom,
    other
  }
}

function readQuestionAnswer(question, field, key, content) {
  const value = content?.[key]
  if (field.choices.size === 0) {
    return isText(value) ? { question: question.question, text: value } : undefined
  }
  const selected = question.multi_select ? value : [value]
  if (
    !Array.isArray(selected) ||
    selected.length === 0 ||
    new Set(selected).size !== selected.length ||
    selected.some((choice) => !field.choices.has(choice) && !(field.other && choice === 'other'))
  ) {
    return undefined
  }
  const otherSelected = selected.includes('other')
  const text = content?.[`${key}_other`]
  if (otherSelected ? !isText(text) : text !== undefined) {
    return undefined
  }
  return {
    question: question.question,
    choices: selected.map((choice) =>
      choice === 'other' ? field.custom : field.choices.get(choice)
    ),
    ...(otherSelected ? { text } : {})
  }
}

function elicitation(sessionId, message, properties, required) {
  return {
    sessionId,
    mode: 'form',
    message,
    requestedSchema: { type: 'object', properties, required }
  }
}

async function answerQuestions(request, sessionId, ask, signal) {
  const fields = request.questions.map(questionField)
  const properties = {}
  const required = []
  for (const [index, field] of fields.entries()) {
    const key = `question${index + 1}`
    properties[key] = field.property
    required.push(key)
    if (field.other) {
      properties[`${key}_other`] = { type: 'string', title: field.custom, minLength: 1 }
    }
  }
  const reply = await ask(
    'elicitation/create',
    elicitation(sessionId, '', properties, required),
    signal
  )
  if (signal.aborted || reply?.action === 'cancel' || reply?.action === 'decline') {
    return cancelled
  }
  if (reply?.action !== 'accept') {
    return unsupported
  }
  const answers = request.questions.map((question, index) =>
    readQuestionAnswer(question, fields[index], `question${index + 1}`, reply.content)
  )
  if (answers.some((answer) => !answer)) {
    return unsupported
  }
  const [only] = answers
  return answers.length === 1 &&
    !request.questions[0].multi_select &&
    only.text === undefined &&
    only.choices?.length === 1
    ? nativeAnswer(request, '--answer', only.choices[0])
    : nativeJsonAnswer(request, answers)
}

function permissionOption(optionId, kind, name) {
  return { optionId, kind, name }
}

async function answerPermission(request, sessionId, ask, signal) {
  const plan = request.kind === 'plan'
  const options = plan
    ? [
        permissionOption('approve', allowOnce, '批准计划'),
        permissionOption('revise', 'reject_once', '要求修改')
      ]
    : request.options.map(({ label, value }) =>
        permissionOption(value, value === allowOnce ? allowOnce : 'reject_once', label)
      )
  const toolCall = {
    toolCallId: request.requestId,
    title: plan ? '审核纳米 Work 计划' : request.question,
    kind: 'other',
    status: 'pending',
    ...(plan
      ? { _meta: { 'namiwork/plan': request.plan } }
      : {
          _meta: { 'namiwork/execution-protection': true },
          content: [{ type: 'content', content: { type: 'text', text: request.description } }]
        })
  }
  const reply = await ask('session/request_permission', { sessionId, toolCall, options }, signal)
  if (signal.aborted || reply?.outcome?.outcome === 'cancelled') {
    return cancelled
  }
  const decision = reply?.outcome?.optionId
  if (
    reply?.outcome?.outcome !== 'selected' ||
    !options.some((option) => option.optionId === decision)
  ) {
    return unsupported
  }
  if (!plan || decision !== 'revise') {
    return nativeJsonAnswer(request, { decision })
  }

  // Core refuses an empty revision request. Preserve explicit feedback from the plan card if offered.
  let feedback = reply._meta?.['namiwork/feedback']
  if (!isText(feedback)) {
    const form = elicitation(
      sessionId,
      '请告诉纳米 Work 如何修改计划。',
      { feedback: { type: 'string', title: '修改要求', minLength: 1 } },
      ['feedback']
    )
    const result = await ask('elicitation/create', form, signal)
    if (signal.aborted || result?.action === 'cancel' || result?.action === 'decline') {
      return cancelled
    }
    feedback = result?.action === 'accept' ? result.content?.feedback : undefined
  }
  return isText(feedback) ? nativeJsonAnswer(request, { decision, feedback }) : unsupported
}

export async function answerNamiWorkRequest(request, sessionId, ask, signal) {
  if (signal.aborted) {
    return cancelled
  }
  if (
    !isId(sessionId) ||
    !request ||
    !['ask', 'plan', 'execution_protection'].includes(request.kind) ||
    ![request.sessionId, request.runId, request.requestId].every(isId)
  ) {
    return unsupported
  }
  try {
    return request.kind === 'ask'
      ? await answerQuestions(request, sessionId, ask, signal)
      : await answerPermission(request, sessionId, ask, signal)
  } catch {
    return signal.aborted ? cancelled : unsupported
  }
}
