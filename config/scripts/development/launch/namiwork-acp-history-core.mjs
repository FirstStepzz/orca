import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import WebSocket from 'ws'

function expand(path, home) {
  return path.startsWith('~/') ? join(home, path.slice(2)) : path
}

function connection() {
  const osHome = homedir()
  let gateway = process.env.NAMIWORK_CORE_URL
  if (!gateway) {
    if (
      !process.env.NMCORE_CONFIG_DIR?.trim() &&
      (process.env.NMCORE_DATA_DIR?.trim() || process.env.NMCORE_WORKSPACE?.trim())
    ) {
      // Core's legacy directory selection can use a sibling config. Require its explicit URL.
      return null
    }
    const directory = expand(process.env.NMCORE_CONFIG_DIR?.trim() || '~/.namiwork', osHome)
    let compat
    try {
      compat = parse(readFileSync(join(directory, 'config.toml'), 'utf8')).gateway?.compat
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error
      }
    }
    if (compat?.enabled === false) {
      return null
    }
    const host = compat?.host ?? '127.0.0.1'
    gateway = `ws://${host.includes(':') ? `[${host}]` : host}:${compat?.port ?? 19798}/`
  }
  const url = new URL(gateway)
  if (url.hostname === 'localhost') {
    url.hostname = '127.0.0.1'
  }
  const loopback =
    (isIPv4(url.hostname) && url.hostname.startsWith('127.')) || url.hostname === '[::1]'
  if (!loopback || !['ws:', 'wss:'].includes(url.protocol) || url.username || url.password) {
    return null
  }
  const home = process.env.NAMIWORK_HOME?.trim() || osHome
  const state = expand(process.env.NAMIWORK_STATE_DIR?.trim() || '~/.namiwork', home)
  const token = readFileSync(join(state, 'runtime', 'desktop-capability-token'), 'utf8').trim()
  return token && token.length <= 512 && !/[\r\n]/.test(token) ? { url, token } : null
}

export function verifyNamiworkSessionWorkspace(sessionId, workspaceRoot, signal) {
  if (signal?.aborted) {
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    let socket
    try {
      const endpoint = connection()
      if (!endpoint) {
        return resolve(false)
      }
      socket = new WebSocket(endpoint.url, {
        origin: 'http://namiwork-cli.local',
        headers: { 'x-nami-desktop-token': endpoint.token },
        handshakeTimeout: 5_000,
        maxPayload: 2 * 1024 * 1024
      })
    } catch {
      return resolve(false)
    }
    const hello = randomUUID()
    const verification = randomUUID()
    const time = setTimeout(lost, 8_000)
    let challenged = false
    let checking = false
    let settled = false
    function finish(result) {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(time)
      signal?.removeEventListener('abort', lost)
      socket.terminate()
      resolve(result)
    }
    function lost() {
      finish(false)
    }
    function send(id, method, params) {
      socket.send(JSON.stringify({ type: 'req', id, method, params }), (error) => {
        if (error) {
          lost()
        }
      })
    }
    signal?.addEventListener('abort', lost, { once: true })
    socket.once('close', lost)
    socket.on('error', lost)
    socket.on('message', (data, binary) => {
      if (binary || settled) {
        return
      }
      let frame
      try {
        frame = JSON.parse(data.toString())
      } catch {
        return
      }
      if (frame?.type === 'event' && frame.event === 'connect.challenge' && !challenged) {
        challenged = true
        send(hello, 'connect', {
          minProtocol: 3,
          maxProtocol: 3,
          client: { id: 'namiwork-cli', version: '1.0.0', platform: 'macos', mode: 'cli' }
        })
      } else if (frame?.type === 'res' && frame.id === hello && !checking) {
        if (
          !challenged ||
          frame.ok !== true ||
          !frame.payload?.features?.methods?.includes('workDirectory.matchesTask')
        ) {
          finish(false)
          return
        }
        checking = true
        send(verification, 'workDirectory.matchesTask', { sessionId, workspaceRoot })
      } else if (frame?.type === 'res' && frame.id === verification && checking) {
        finish(
          frame.ok === true &&
            frame.payload?.protocolVersion === 1 &&
            frame.payload?.matches === true
        )
      }
    })
  })
}
