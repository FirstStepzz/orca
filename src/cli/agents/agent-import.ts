import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { structuredAgentSessionCreateParams } from '#shared/agent-session/lifecycle/operations/structured-agent-session-create'
import type {
  AgentSessionAttachResult,
  AgentSessionMutationResult
} from '#shared/agent-session/agent-session-wire'
import {
  createOrcaSessionId,
  formatOrcaSessionAddress,
  isOrcaSessionId
} from '#shared/agent-session/identity/orca-session-address'
import { getRequiredStringFlag } from '../arguments/flags'
import type { CommandHandler } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'
import { isReplyLost } from '../runtime/connection/client-error-recovery'
import { getRequiredWorktreeSelector } from '../workspace-selection/workspace-selector'

export const AGENT_IMPORT_HANDLERS: Record<string, CommandHandler> = {
  'agent import': async ({ flags, client, cwd, json }) => {
    const agent = getRequiredStringFlag(flags, 'agent')
    if (agent !== 'namiwork' && agent !== 'codex') {
      throw new RuntimeClientError('invalid_argument', 'agent import supports namiwork and codex.')
    }
    const name = agent === 'codex' ? 'Codex' : 'Nami Work'
    const nativeSessionId = getRequiredStringFlag(flags, 'native-session')
    // Nami Work also accepts GUIDs without RFC version and variant bits.
    const idSchema = agent === 'codex' ? z.uuid() : z.guid()
    if (!idSchema.safeParse(nativeSessionId).success) {
      throw new RuntimeClientError(
        'invalid_argument',
        `Expected a ${name} UUID for --native-session.`
      )
    }
    const worktree = await getRequiredWorktreeSelector(flags, 'worktree', cwd, client)
    const sessionId = createOrcaSessionId(randomUUID)
    const response = await client
      .call<AgentSessionMutationResult<AgentSessionAttachResult>>(
        'agentSession.create',
        structuredAgentSessionCreateParams({
          sessionId,
          worktree,
          agent,
          resumeFrom: { providerSessionId: nativeSessionId },
          randomUuid: randomUUID
        }),
        { timeoutMs: 85_000 }
      )
      .catch((error: unknown) => {
        if (!isReplyLost(error)) {
          throw error
        }
        throw new RuntimeClientError(
          'operation_unknown',
          `The import may have finished. Check ${formatOrcaSessionAddress(sessionId)} on this host with orca agent show.`
        )
      })
    if (!response.result.ok) {
      const refusal = response.result.refusal
      if (
        refusal.code === 'agent_session_conflict' ||
        refusal.code === 'agent_session_ownership_unknown'
      ) {
        const existing = refusal.details?.owner?.sessionId
        if (existing && isOrcaSessionId(existing)) {
          throw new RuntimeClientError(
            refusal.code,
            `${name} conversation is already open as ${formatOrcaSessionAddress(existing)}.`
          )
        }
      }
      if (refusal.code === 'agent_session_identity_required') {
        throw new RuntimeClientError(
          refusal.code,
          `Unable to verify the saved ${name} conversation. Select its original workspace on the same host, and wait for any active turn to finish.`
        )
      }
      throw new RuntimeClientError(refusal.code, refusal.message)
    }
    const summary = {
      sessionId,
      nativeSessionId,
      ...(response.result.value.tabId ? { tabId: response.result.value.tabId } : {})
    }
    printResult(
      { ...response, result: summary },
      json,
      () => `Imported ${name} conversation as ${formatOrcaSessionAddress(sessionId)}.`
    )
  }
}
