import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { ORCA_APP_RESOURCES_PATH_ENV } from '#shared/runtime/desktop-bun-aot-runtime'
import { resolveExecutableCommandAsync } from '#shared/shell/command-resolution/node-cli-command-async-resolution'

const resourcesPath = process.resourcesPath ?? process.env[ORCA_APP_RESOURCES_PATH_ENV]

export function isNamiworkDistribution(): boolean {
  // Every macOS package of this fork bundles the adapter, independent of the user's CLI install.
  return process.platform === 'darwin' && Boolean(resourcesPath && isAbsolute(resourcesPath))
}

export function namiworkAdapterPath(): string | null {
  if (process.platform !== 'darwin') {
    return null
  }
  const override = process.env.ORCA_NAMIWORK_ACP_COMMAND?.trim()
  if (override && isAbsolute(override)) {
    return override
  }
  if (resourcesPath && isAbsolute(resourcesPath)) {
    return join(resourcesPath, 'bin', 'namiwork-acp')
  }
  // A managed SSH server runs under plain Node without Electron's resourcesPath.
  return process.env.ORCA_ORCAD_SLOT_BUNDLE === '1'
    ? '/Applications/Orca.app/Contents/Resources/bin/namiwork-acp'
    : null
}

export async function namiworkLaunchEnv(command: string): Promise<Record<string, string> | null> {
  if (!(await resolveExecutableCommandAsync(command))) {
    return null
  }
  const appCliPath = join(
    'Namiwork.app',
    'Contents',
    'Resources',
    'bundled-nmcore',
    `darwin-${process.arch}`,
    'namiwork'
  )
  // Finder and managed servers can have different PATHs from an interactive shell.
  for (const file of [
    process.env.NAMIWORK_CLI?.trim(),
    join(homedir(), '.local', 'bin', 'namiwork'),
    join('/Applications', appCliPath),
    join(homedir(), 'Applications', appCliPath)
  ]) {
    if (file && isAbsolute(file) && (await resolveExecutableCommandAsync(file))) {
      return { NAMIWORK_CLI: file }
    }
  }
  return null
}
