import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parse } from 'smol-toml'
import WebSocket from 'ws'

const handshakeTimeoutMs = 5_000
// Core may wait up to two minutes to identify the active engine's steering mode.
const steeringTimeoutMs = 125_000
const knownRejections = new Set([
  'RUN_NOT_ACTIVE',
  'STEERING_NOT_READY',
  'STEERING_CHANNEL_CLOSED',
  'STEERING_PERSIST_FAILED'
])

function nativePath(path, home) {
  return path.startsWith('~/') ? join(home, path.slice(2)) : path
}

function loopbackCoreUrl() {
  let address = process.env.NAMIWORK_CORE_URL
  if (!address) {
    const directory = nativePath(process.env.NMCORE_CONFIG_DIR?.trim() || '~/.namiwork', homedir())
    let compat
    try {
      compat = parse(readFileSync(join(directory, 'config.toml'), 'utf8')).gateway?.compat
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error
      }
    }
    const host = compat?.host ?? '127.0.0.1'
    address = `ws://${host.includes(':') ? `[${host}]` : host}:${compat?.port ?? 19798}/`
  }
  const url = new URL(address)
  if (url.hostname === 'localhost') {
    url.hostname = '127.0.0.1'
  }
  const loopback =
    (isIPv4(url.hostname) && url.hostname.startsWith('127.')) || url.hostname === '[::1]'
  if (!loopback || !['ws:', 'wss:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Native steering requires a loopback Core address')
  }
  return url
}

function coreCapabilityToken() {
  const home = process.env.NAMIWORK_HOME?.trim() || homedir()
  const state = nativePath(process.env.NAMIWORK_STATE_DIR?.trim() || '~/.namiwork', home)
  const value = readFileSync(join(state, 'runtime', 'desktop-capability-token'), 'utf8').trim()
  if (!value || value.length > 512 || /[\r\n]/.test(value)) {
    throw new Error('Invalid native Core capability')
  }
  return value
}

function coreSteering({ request, signal, isActive } = {}) {
  const fallback = request ? 'turnEndRequired' : false
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(fallback)
      return
    }
    let socket
    try {
      socket = new WebSocket(loopbackCoreUrl(), {
        origin: 'http://namiwork-cli.local',
        headers: { 'x-nami-desktop-token': coreCapabilityToken() },
        handshakeTimeout: handshakeTimeoutMs,
        maxPayload: 2 * 1024 * 1024
      })
    } catch {
      resolve(fallback)
      return
    }
    const connectId = randomUUID()
    const steerRequestId = randomUUID()
    let challenged = false
    let submitted = false
    let timer = setTimeout(lost, handshakeTimeoutMs)

    function settle(value) {
      clearTimeout(timer)
      signal?.removeEventListener('abort', lost)
      socket.terminate()
      resolve(value)
    }

    function lost() {
      // An uncertain receipt must never cause the host to resubmit the same text as a new turn.
      settle(submitted ? 'unknown' : fallback)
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
    socket.on('message', (value, binary) => {
      if (binary) {
        return
      }
      let frame
      try {
        frame = JSON.parse(value.toString())
      } catch {
        return
      }
      if (frame?.type === 'event' && frame.event === 'connect.challenge' && !challenged) {
        challenged = true
        send(connectId, 'connect', {
          minProtocol: 3,
          maxProtocol: 3,
          client: { id: 'namiwork-cli', version: '1.0.0', platform: 'macos', mode: 'cli' }
        })
      } else if (frame?.type === 'res' && frame.id === connectId && !submitted) {
        const methods = frame.payload?.features?.methods
        const supported =
          frame.ok === true && Array.isArray(methods) && methods.includes('chat.steer')
        if (!request || !supported || !isActive()) {
          settle(request ? fallback : supported)
          return
        }
        submitted = true
        clearTimeout(timer)
        timer = setTimeout(lost, steeringTimeoutMs)
        send(steerRequestId, 'chat.steer', request)
      } else if (frame?.type === 'res' && frame.id === steerRequestId && submitted) {
        const receipt = frame.payload
        if (
          frame.ok === true &&
          receipt?.ok === true &&
          receipt.queued === true &&
          receipt.runId === request.runId &&
          receipt.steerId === request.steerId
        ) {
          settle('injected')
        } else if (frame.ok === false && knownRejections.has(frame.error?.code)) {
          settle(fallback)
        } else {
          settle('unknown')
        }
      }
    })
  })
}

export function supportsNamiworkSteering() {
  return coreSteering()
}

function steerNamiworkTurn(request, signal, isActive) {
  return coreSteering({ request, signal, isActive })
}

export async function steerNamiworkSession(session, { prompt, clientMessageId }) {
  const turn = session?.turn
  if (
    !turn ||
    !Array.isArray(prompt) ||
    prompt.some((part) => part?.type !== 'text' || typeof part.text !== 'string') ||
    typeof clientMessageId !== 'string' ||
    !clientMessageId.trim() ||
    clientMessageId.length > 256
  ) {
    return 'turnEndRequired'
  }
  const message = prompt
    .map((part) => part.text)
    .join('\n\n')
    .trim()
  if (!message || Buffer.byteLength(message, 'utf8') > 128 * 1024) {
    return 'turnEndRequired'
  }
  const previous = turn.steering.get(clientMessageId)
  if (previous) {
    return previous
  }
  if (turn.steering.size >= 128) {
    return 'turnEndRequired'
  }
  const delivery = (async () => {
    await Promise.race([turn.nativeRunReady.promise, delay(6_000, null, { ref: false })])
    const { runId, sessionKey, nativeSessionId: sessionId } = turn
    const active = () =>
      session.turn === turn &&
      turn.runId === runId &&
      turn.nativeSessionId === sessionId &&
      turn.sessionKey === sessionKey &&
      !turn.cancelled &&
      !turn.terminalReason &&
      !!turn.child
    if (!runId || !sessionId || !sessionKey || !active()) {
      return 'turnEndRequired'
    }
    return steerNamiworkTurn(
      { runId, sessionKey, sessionId, steerId: clientMessageId, message },
      turn.controller.signal,
      active
    )
  })()
  turn.steering.set(clientMessageId, delivery)
  return delivery
}
