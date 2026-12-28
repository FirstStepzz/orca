import type { AgentJournalPlanApprovalSubject } from '../../../shared/agent-session/journal/agent-session-journal-approval-subject'
import { terminalSafe } from '../../../shared/terminal/output/terminal-safe-text'
import { boundJournalPromptText } from '../../native-chat/agent-session-journal/item-lifecycle/journal-prompt-body-bounds'
import {
  RequestPermissionResponseSchema,
  type ToolCallUpdate
} from '../generated/acp-protocol.generated'
import { readAcpPermissionRequest } from '../protocol/acp-permission-requests'
import { acpPermissionPresentation } from '../requests/acp-timeline-requests'
import type { AcpDialect, AcpRequestPresentation } from './acp-dialect'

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
  clientCapabilities: { elicitation: { form: {} } },
  // Native execution-protection requests attach the reason as tool content.
  permissionContentIsReason: true,
  interactionModes: { default: 'default', standard: 'standard', plan: 'plan', goal: 'goal' },
  requiresInteractionModeWrite: true,
  structuredPlanTasks: true,
  request: planReview
}
