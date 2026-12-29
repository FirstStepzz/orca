import type { AgentJournalPlanApprovalSubject } from '#shared/agent-session/journal/agent-session-journal-approval-subject'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'
import { terminalSafe } from '#shared/terminal/output/terminal-safe-text'
import { z } from 'zod'
import { boundJournalPromptText } from '../../native-chat/agent-session-journal/item-lifecycle/journal-prompt-body-bounds'
import {
  RequestPermissionResponseSchema,
  type ToolCallUpdate
} from '../generated/acp-protocol.generated'
import { readAcpPermissionRequest } from '../protocol/acp-permission-requests'
import { acpPermissionPresentation } from '../requests/acp-timeline-requests'
import type { AcpDialect, AcpRequestPresentation } from './acp-dialect'
import { ACP_EXTENSION_SESSION_STEERING, type AcpSessionSteering } from './acp-steering-dialect'

const steeringReply = lazyZodSchema(() =>
  z.looseObject({ outcome: z.enum(['injected', 'turnEndRequired', 'unknown']) })
)

const namiworkSteering = {
  ...ACP_EXTENSION_SESSION_STEERING,
  live: true,
  async steer(connection, sessionId, { prompt, clientMessageId }) {
    const reply = await connection
      // Core can wait up to 125 seconds for steering mode before reconciling delivery.
      .requestExtension('_session/steering', { sessionId, prompt, clientMessageId }, 155_000)
      .catch(() => {
        // An ACP error might follow a successful write. Fallback would risk sending it twice.
        throw new Error('Nami Work steering delivery could not be confirmed')
      })
    const outcome = steeringReply.safeParse(reply).data?.outcome
    if (!outcome || outcome === 'unknown') {
      throw new Error('Nami Work steering delivery could not be confirmed')
    }
    return outcome
  }
} satisfies AcpSessionSteering

function planApproval({ _meta }: ToolCallUpdate): AgentJournalPlanApprovalSubject | undefined {
  const markdown = _meta?.['namiwork/plan']
  if (typeof markdown !== 'string') {
    return undefined
  }
  const text = terminalSafe(boundJournalPromptText(markdown)).trim()
  return text ? { kind: 'plan', text } : undefined
}

function planReview(method: string, params: unknown): AcpRequestPresentation | undefined {
  const request =
    method === 'session/request_permission' ? readAcpPermissionRequest(params, () => {}) : null
  if (!request || !planApproval(request.toolCall)) {
    return undefined
  }
  const revise = request.options.find(({ kind }) => kind === 'reject_once')
  const presentation = acpPermissionPresentation(request, undefined, undefined, { planApproval })
  if (!revise || presentation.body.kind !== 'approval') {
    return presentation
  }
  return {
    body: { ...presentation.body, declineFeedback: true },
    reply(response) {
      const reply = RequestPermissionResponseSchema.parse(presentation.reply(response))
      // Native planning consumes revision feedback in the same approval reply.
      return response?.kind === 'option' &&
        response.optionId === revise.optionId &&
        response.feedback
        ? { ...reply, _meta: { 'namiwork/feedback': response.feedback } }
        : reply
    }
  }
}

export const NAMIWORK_ACP_DIALECT: AcpDialect = {
  sessionSteering: namiworkSteering,
  clientCapabilities: { elicitation: { form: {} } },
  // Native execution-protection requests attach the reason as tool content.
  permissionContentIsReason: true,
  interactionModes: { default: 'default', standard: 'standard', plan: 'plan', goal: 'goal' },
  requiresInteractionModeWrite: true,
  structuredPlanTasks: true,
  request: planReview
}
