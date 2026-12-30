// Server-owned worker rows, read on the orchestration reader thread.
// Kept free of runtime code so the reader worker's graph stays small.
import type { OrchestrationDbConnection } from '../../runtime/orchestration/db/orchestration-db'
import type { RemoteDispatchRow } from '../../runtime/orchestration/db/remote-owned/remote-dispatch-records'

export type ServerOwnedWorkerRow = Pick<
  RemoteDispatchRow,
  | 'dispatch_id'
  | 'environment_id'
  | 'task_id'
  | 'status'
  | 'worker_state'
  | 'agent'
  | 'task_settled_here'
  | 'progress_note'
  | 'progress_updated_at'
  | 'created_at'
  | 'updated_at'
> & {
  requested_id: string
  spec: string
  task_title: string | null
  display_name: string | null
  link_state: string | null
  server_name: string | null
}

// A paired follow-up creates its Task only on the execution host. Keep the linked Task's
// display name when available, but take all lifecycle facts from the newest Dispatch.
const SERVER_OWNED_WORKERS_SQL = `WITH RECURSIVE chain(ref, id) AS (
  SELECT value, value FROM json_each(?)
  UNION
  SELECT c.ref, next.dispatch_id FROM chain c
    JOIN remote_dispatches next ON next.follow_up_of_dispatch_id = c.id
)
SELECT c.ref AS requested_id, r.dispatch_id, r.environment_id, r.task_id, r.status,
  r.worker_state, r.agent, r.task_settled_here, r.progress_note, r.progress_updated_at,
  r.created_at, r.updated_at, COALESCE(t.spec, '') AS spec, t.task_title, t.display_name,
  l.state AS link_state, l.server_name
  FROM chain c JOIN remote_dispatches r ON r.dispatch_id = c.id
  JOIN remote_dispatches origin ON origin.dispatch_id = c.ref AND origin.conversation_id = r.conversation_id
  LEFT JOIN tasks t ON t.id = origin.task_id AND t.run_id = origin.run_id
  LEFT JOIN remote_run_links l ON l.conversation_id = r.conversation_id
  WHERE NOT EXISTS (SELECT 1 FROM remote_dispatches next WHERE next.follow_up_of_dispatch_id = c.id)`

export function readServerOwnedWorkerRows(
  connection: OrchestrationDbConnection,
  dispatchIds: readonly string[]
): ServerOwnedWorkerRow[] {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: SERVER_OWNED_WORKERS_SQL selects exact ServerOwnedWorkerRow columns.
  return connection.db
    .prepare(SERVER_OWNED_WORKERS_SQL)
    .all(JSON.stringify(dispatchIds)) as ServerOwnedWorkerRow[]
}
