import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { ORCA_APP_RESOURCES_PATH_ENV } from '../../shared/runtime/desktop-bun-aot-runtime'

function bundledAdapter(): string | undefined {
  const resourcesPath = process.resourcesPath ?? process.env[ORCA_APP_RESOURCES_PATH_ENV]
  if (process.platform === 'darwin' && resourcesPath && isAbsolute(resourcesPath)) {
    return join(resourcesPath, 'bin', 'namiwork-acp')
  }
}

function isExecutableFile(file: string | undefined): file is string {
  if (!file || !isAbsolute(file)) {
    return false
  }
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

export function findNamiworkInstallation(): { command: string; cli: string } | null {
  if (process.platform !== 'darwin') {
    return null
  }
  const command = [process.env.ORCA_NAMIWORK_ACP_COMMAND?.trim(), bundledAdapter()].find(
    isExecutableFile
  )
  const appCliPath = join(
    'Namiwork.app',
    'Contents',
    'Resources',
    'bundled-nmcore',
    `darwin-${process.arch}`,
    'namiwork'
  )
  // Finder launches need stable paths even when the Namiwork installer has not added the CLI to PATH.
  const cli = [
    process.env.NAMIWORK_CLI?.trim(),
    join(homedir(), '.local', 'bin', 'namiwork'),
    join('/Applications', appCliPath),
    join(homedir(), 'Applications', appCliPath)
  ].find(isExecutableFile)
  return command && cli ? { command, cli } : null
}

export function isNamiworkDistribution(): boolean {
  const adapter = bundledAdapter()
  // Upstream releases lack this resource. Keep replacement updates disabled even if Namiwork is removed.
  return adapter !== undefined && existsSync(adapter)
}
