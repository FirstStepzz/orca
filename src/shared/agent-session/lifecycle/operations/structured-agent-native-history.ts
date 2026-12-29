import type { AgentSessionAccountHome } from '../accounts/agent-session-account-home'

/** Some providers expose history through their local authenticated runtime, with no readable transcript file. */
export type StructuredAgentNativeHistoryReader = (input: {
  providerSessionId: string
  workspaceCwd: string
  launchEnv: NodeJS.ProcessEnv
  accountHome: AgentSessionAccountHome
  findOwner: (matches: (providerId: string) => Promise<boolean>) => Promise<void>
}) => Promise<{
  messages: { id: string; role: 'user' | 'assistant'; text: string; at?: number }[]
  title?: string
}>
