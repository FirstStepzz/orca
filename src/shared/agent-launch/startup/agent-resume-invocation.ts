/** null permits any conversation, e.g. bare --continue.
 *  `scope: 'cwd'` marks targetless invocations that only resume sessions in the process's
 *  working directory (e.g. `claude --continue`).
 *  `opensPicker` marks targetless invocations where the user picks inside the CLI, from any project
 *  (e.g. bare `claude --resume`); only a chat that may still be writing refuses one. */
export type StructuredAgentResumeInvocation = {
  target: string | null
  scope?: 'cwd'
  opensPicker?: true
}

/** Marker flags match case-insensitively; another option is never a target. */
export function resumeInvocationAfterMarker(
  args: readonly string[],
  markers: readonly string[]
): StructuredAgentResumeInvocation | null {
  return invocationAfter(
    args,
    args.findIndex((token) => markers.includes(token.toLowerCase()))
  )
}

function invocationAfter(
  args: readonly string[],
  markerIndex: number
): StructuredAgentResumeInvocation | null {
  if (markerIndex === -1) {
    return null
  }
  const candidate = args[markerIndex + 1]
  return { target: candidate && !candidate.startsWith('-') ? candidate : null }
}

/** Parse target-less flags or marker values, including --marker=value, with exact CLI option matching. */
export function resumeInvocationFromOptions(
  args: readonly string[],
  options: { targetless: readonly string[]; markers: readonly string[] }
): StructuredAgentResumeInvocation | null {
  if (args.some((token) => options.targetless.includes(token))) {
    return { target: null }
  }
  const inline = args.find((token) =>
    options.markers.some((marker) => token.startsWith(`${marker}=`))
  )
  if (inline !== undefined) {
    const target = inline.slice(inline.indexOf('=') + 1)
    return { target: target.length > 0 ? target : null }
  }
  return invocationAfter(
    args,
    args.findIndex((token) => options.markers.includes(token))
  )
}
