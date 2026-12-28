import { isAbsolute } from 'node:path'
import { GENERIC_ACP_DIALECT } from '../acp/acp-dialects/acp-dialect'
import { hostFolderAccountBinding } from '../acp/launch/acp-account-binding'
import type { AcpLaunchSpec } from '../acp/launch/acp-launch-contract'

export function namiworkAcpLaunchSpec(): AcpLaunchSpec | null {
  const command = process.env.ORCA_NAMIWORK_ACP_COMMAND?.trim()
  if (process.platform !== 'darwin' || !command || !isAbsolute(command)) {
    return null
  }

  return {
    agent: 'namiwork',
    command,
    ignoreAgentCommandSetting: true,
    args: () => [],
    ownPermissionGrantsFullAccess: async () => true,
    providerManagesPermissions: true,
    env: {},
    dialect: GENERIC_ACP_DIALECT,
    loginCommand: [],
    account: hostFolderAccountBinding('ORCA_NAMIWORK_STATE', 'namiwork', []),
    installDirectories: () => [],
    modelDiscovery: {
      kind: 'unavailable',
      reason: '纳米 Work selects its model in the desktop app.'
    },
    instructions: {
      eachStart: true,
      launch: async ({ file }) => ({ args: ['--instructions-file', await file()] })
    },
    botToolsOff: 'This 纳米 Work bridge uses the desktop app’s own tools.',
    keepsEverySession: true,
    transcriptImport: null,
    sessionHistory: {
      rowAgents: [],
      rowSessionId: ({ handle }) => handle.nativeId,
      parseResumeArgs: () => null
    }
  }
}
