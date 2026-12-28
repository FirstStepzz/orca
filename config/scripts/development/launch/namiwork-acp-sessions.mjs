import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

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
