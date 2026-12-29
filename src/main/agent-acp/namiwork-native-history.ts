import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { runProcess } from '@orca/process-host'
import { z } from 'zod'
import { isLegacyAgentSessionAccountHome } from '#shared/agent-session/lifecycle/accounts/agent-session-account-home'
import { readNodeFileWithinLimit } from '#shared/file-content/node-bounded-file-reader'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'
import type { StructuredAgentNativeHistoryReader } from '#shared/agent-session/lifecycle/operations/structured-agent-native-history'
import { namiworkLaunchEnv } from './namiwork-installation'

const nativeHistory = lazyZodSchema(() =>
  z.object({
    nativeId: z.string().min(1).max(256),
    cwd: z.string().min(1).max(4096),
    activeRunIds: z.array(z.string()).max(64),
    messages: z
      .array(
        z.object({
          id: z.string().min(1).max(512),
          role: z.enum(['user', 'assistant']),
          text: z
            .string()
            .min(1)
            .max(512 * 1024),
          at: z.number().finite().nonnegative().optional()
        })
      )
      .max(1024),
    title: z.string().trim().min(1).max(256).optional()
  })
)

export function namiworkNativeHistoryReader(command: string): StructuredAgentNativeHistoryReader {
  return async ({ providerSessionId, workspaceCwd, launchEnv, accountHome, findOwner }) => {
    // Older Orca chats use an ACP UUID around the real Nami Work session ID.
    if (isLegacyAgentSessionAccountHome(accountHome)) {
      await findOwner(async (providerId) => {
        if (!/^[0-9a-f-]{36}$/i.test(providerId)) {
          return false
        }
        const path = join(accountHome.path, 'acp-sessions-v1', `${providerId}.json`)
        const { buffer } = await readNodeFileWithinLimit(path, 16 * 1024, {
          regularFileOnly: true
        }).catch((error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return { buffer: Buffer.from('{}') }
          }
          throw error
        })
        const state = z
          .object({ nativeId: z.string().optional() })
          .parse(JSON.parse(buffer.toString('utf8')))
        return state.nativeId === providerSessionId
      })
    }
    const companionEnv = await namiworkLaunchEnv(command)
    if (!companionEnv) {
      throw new Error('Nami Work is unavailable on this host.')
    }
    const result = await runProcess({
      program: command,
      args: ['--existing-session', providerSessionId, '--workspace', workspaceCwd],
      cwd: workspaceCwd,
      env: { ...launchEnv, ...companionEnv },
      timeoutMs: 40_000,
      maxOutputBytes: 6 * 1024 * 1024,
      killOnOutputLimit: true
    })
    if (result.code !== 0 || result.timedOut || result.outputTruncated) {
      throw new Error('The Nami Work conversation could not be verified on this host.')
    }
    const history = nativeHistory.parse(JSON.parse(result.stdout))
    if (
      history.nativeId !== providerSessionId ||
      (await realpath(history.cwd)) !== (await realpath(workspaceCwd))
    ) {
      throw new Error('The Nami Work conversation belongs to another workspace.')
    }
    if (history.activeRunIds.length > 0) {
      throw new Error('The Nami Work conversation is still running.')
    }
    if (history.messages.length === 0) {
      throw new Error('The Nami Work conversation has no visible history to import.')
    }
    return history
  }
}
