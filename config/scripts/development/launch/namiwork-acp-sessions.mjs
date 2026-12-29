import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { readNamiworkExistingSession } from './namiwork-acp-history.mjs'

const idPattern = /^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/

export function namiworkSessionStore(home) {
  if (!home || !isAbsolute(home)) {
    return null
  }
  const root = join(home, 'acp-sessions-v1')
  return {
    read(id, cwd) {
      if (typeof id !== 'string' || !idPattern.test(id)) {
        return null
      }
      try {
        const saved = JSON.parse(readFileSync(join(root, `${id}.json`), 'utf8'))
        return saved.cwd === cwd ? saved : null
      } catch (error) {
        if (error.code === 'ENOENT') {
          return null
        }
        throw error
      }
    },
    write(id, session) {
      mkdirSync(root, { recursive: true, mode: 0o700 })
      const target = join(root, `${id}.json`)
      const pending = join(root, `.${randomUUID()}.tmp`)
      try {
        // Each chat has its own file, so writes from independent agents cannot replace each other.
        writeFileSync(
          pending,
          JSON.stringify({
            cwd: session.cwd,
            nativeId: session.nativeId,
            ...(session.adopted && { adopted: true }),
            selections: session.selections
          }),
          { mode: 0o600, flag: 'wx' }
        )
        renameSync(pending, target)
      } catch (error) {
        try {
          unlinkSync(pending)
        } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') {
            throw cleanupError
          }
        }
        throw error
      }
    }
  }
}

export async function openNamiworkSession({
  params,
  getModels,
  resume,
  cli,
  sessions,
  sessionStore,
  setOption
}) {
  const cwd = params?.cwd
  if (
    typeof cwd !== 'string' ||
    !isAbsolute(cwd) ||
    !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()
  ) {
    return null
  }
  const sessionId = resume ? params.sessionId : randomUUID()
  if (sessions.get(sessionId)?.turn) {
    return { activeSession: true }
  }
  const saved = resume ? sessionStore?.read(sessionId, cwd) : null
  // Only Orca's adoption path may treat a provider session ID as an external session.
  const adopt = resume && params?._meta?.['orca/namiwork/adopt'] === true && Boolean(sessionStore)
  if (resume && ((!saved && !adopt) || (adopt && saved && saved.nativeId !== sessionId))) {
    return { missingSession: true }
  }
  const imported = adopt
    ? await readNamiworkExistingSession(cli, sessionId, { cwd, forResume: true }).catch(() => null)
    : undefined
  if (imported === null) {
    return { unverifiedSession: true }
  }
  const models = await getModels()
  const session = {
    id: sessionId,
    cwd,
    nativeId: saved?.nativeId ?? imported?.nativeId,
    adopted: Boolean(saved?.adopted || imported),
    needsNativeVerification: Boolean(saved?.nativeId),
    defaultModel: models.defaultId,
    modelOptions: models.options,
    selections: {}
  }
  if (imported?.model) {
    setOption(session, 'model', imported.model)
  }
  if (imported?.effort) {
    setOption(session, 'effort', imported.effort)
  }
  // A retired model still belongs to the saved conversation. Ignore only its stale option.
  for (const [key, value] of Object.entries(saved?.selections ?? {})) {
    setOption(session, key, value)
  }
  if (Array.isArray(params.configOptions)) {
    for (const option of params.configOptions) {
      if (!setOption(session, option?.configId, option?.value)) {
        return { invalidOption: true }
      }
    }
  }
  if (!resume || (imported && !saved)) {
    sessionStore?.write(sessionId, session)
  }
  sessions.set(sessionId, session)
  return { sessionId, session }
}
