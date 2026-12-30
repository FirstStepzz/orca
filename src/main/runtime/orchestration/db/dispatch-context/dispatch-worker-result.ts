/** Provider failures that end a worker's attempt with its turn. */
export const PROVIDER_TURN_FAILURE_KINDS: ReadonlySet<string | undefined> = new Set([
  'providerResponseFailed',
  'providerSafetyStopped'
])
const TURN_FAILURE_PROVENANCE = 'turn_failure'

// These reports are built with provenance first, so ownership can be read without decoding the report.
const TURN_FAILURE_PREFIX = `{"provenance":"${TURN_FAILURE_PROVENANCE}",`

export function encodeTurnFailureResult(
  report: Record<string, unknown> & { provenance?: never }
): string {
  return JSON.stringify({ provenance: TURN_FAILURE_PROVENANCE, ...report })
}

export function ownsTurnFailure(result: string | null | undefined): boolean {
  return result?.startsWith(TURN_FAILURE_PREFIX) === true
}

/** Explicit edits retain their content but release the automatic report's ownership. */
export function explicitTaskResult(result: string | undefined): string | undefined {
  return ownsTurnFailure(result)
    ? result?.replace(TURN_FAILURE_PREFIX, '{"provenance":"task_update",')
    : result
}

export function dispatchWorkerResult(
  taskResult: string | null | undefined,
  dispatchFailure: string | null | undefined
): string | null {
  return (
    (ownsTurnFailure(taskResult) ? null : taskResult) ??
    (ownsTurnFailure(dispatchFailure) ? (dispatchFailure ?? null) : null)
  )
}

function ownsTurnFailureSql(column: string): string {
  return `substr(${column}, 1, ${TURN_FAILURE_PREFIX.length}) = '${TURN_FAILURE_PREFIX}'`
}

export function sharedTaskResultSql(column: string): string {
  return `CASE WHEN ${ownsTurnFailureSql(column)} THEN NULL ELSE ${column} END`
}

// A refusal keeps the worker_done type for auditing. Only the first matching report
// belongs to this attempt, never a late resend from the same terminal.
export const REMOTE_WORKER_REPORT_FROM_SQL = `FROM message_dispatch_provenance p
  JOIN messages m ON m.id = p.message_id
  WHERE p.dispatch_id = r.dispatch_id AND p.task_id = r.task_id
    AND m.run_id = r.run_id AND m.to_handle = 'run:' || r.run_id
    AND m.type = 'worker_done' AND m.delivery_contract <> 'audit_only'
    AND CASE WHEN json_valid(m.payload) THEN
      json_type(m.payload, '$._orcaLifecycleRejection') IS NULL
      AND json_extract(m.payload, '$.dispatchId') = r.dispatch_id
      AND json_extract(m.payload, '$.taskId') = r.task_id
      AND json_extract(m.payload, '$.outcome') IN ('succeeded', 'failed')
      AND (r.status IN ('pending', 'dispatched') OR
        json_extract(m.payload, '$.outcome') = CASE WHEN r.status = 'completed' THEN 'succeeded' ELSE 'failed' END)
    END
  ORDER BY m.sequence LIMIT 1`

export const DISPATCH_WORKER_RESULT_SQL = `COALESCE(
  ${sharedTaskResultSql('t.result')},
  CASE WHEN ${ownsTurnFailureSql('d.last_failure')} THEN d.last_failure END)`
