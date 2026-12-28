import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { NAMIWORK_ACP_DIALECT } from '../acp/acp-dialects/namiwork-dialect'
import { hostFolderAccountBinding } from '../acp/launch/acp-account-binding'
import type { AcpLaunchSpec } from '../acp/launch/acp-launch-contract'
import { findNamiworkInstallation } from './namiwork-installation'

const namiworkModelsSchema = lazyZodSchema(() =>
  z.array(
    z.object({
      id: z.string().min(1),
      label: z.string().min(1),
      isDefault: z.literal(true).optional(),
      efforts: z.array(z.object({ value: z.string().min(1), label: z.string().min(1) })).optional(),
      defaultEffort: z.string().min(1).optional()
    })
  )
)

export function namiworkAcpLaunchSpec(): AcpLaunchSpec | null {
  const installation = findNamiworkInstallation()
  if (!installation) {
    return null
  }

  return {
    agent: 'namiwork',
    command: installation.command,
    ignoreAgentCommandSetting: true,
    args: () => [],
    ownPermissionGrantsFullAccess: async () => true,
    providerManagesPermissions: true,
    env: { NAMIWORK_CLI: installation.cli },
    dialect: NAMIWORK_ACP_DIALECT,
    loginCommand: [],
    account: hostFolderAccountBinding('ORCA_NAMIWORK_STATE', 'namiwork', []),
    installDirectories: () => [],
    modelDiscovery: {
      // Initialization reads the native catalog without opening a conversation or running tools.
      kind: 'initialize',
      listingNamesConfiguredModel: true,
      async read({ _meta }) {
        const listing = namiworkModelsSchema.safeParse(_meta?.namiworkModels)
        return listing.success
          ? listing.data.map(({ id, label, isDefault, efforts = [], defaultEffort }) => ({
              id,
              label,
              isDefault: isDefault === true,
              efforts,
              ...(defaultEffort && efforts.some(({ value }) => value === defaultEffort)
                ? { defaultEffort, declaredDefaultEffort: defaultEffort }
                : {})
            }))
          : []
      }
    },
    // The catalog comes from the adapter modules, which can change independently of the shell launcher.
    modelConfigFiles: () =>
      ['.mjs', '-events.mjs', '-requests.mjs', '-sessions.mjs'].map(
        (suffix) => `${installation.command}${suffix}`
      ),
    instructions: {
      eachStart: true,
      launch: async ({ file }) => ({ args: ['--instructions-file', await file()] })
    },
    botToolsOff: 'This 纳米 Work bridge uses the desktop app’s own tools.',
    keepsEverySession: true,
    resumePreference: 'resume',
    transcriptImport: null,
    sessionHistory: {
      rowAgents: [],
      rowSessionId: ({ handle }) => handle.nativeId,
      parseResumeArgs: () => null
    }
  }
}
