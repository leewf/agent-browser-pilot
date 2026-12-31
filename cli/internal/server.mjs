/**
 * Agent Browser Pilot — 内置本机 HTTP/WebSocket 连接服务（CLI 内部模块）。
 *
 * 由 cli/pilot-cli.mjs 统一托管，不直接对业务层暴露。
 * 提供：
 *   - WebSocket /extension（扩展控制通道）
 *   - HTTP /health、/shutdown、/cdp、/cdp/batch、/events、/instances
 *   - HTTP /events/subscribe、/events/wait、/screencast/{start,stream,stop}
 */

import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { BridgeError, setRequestId } from './protocol.mjs'
import { RelayConnections, prepareCdp } from './relay.mjs'
import { RelayEvents } from './events.mjs'
import { RelayScreencast } from './screencast.mjs'
import { loadEnvFiles, createEnvGetter } from './env.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MAX_JSON_BYTES = 8 * 1024 * 1024
const MAX_CONTROL_BYTES = 32 * 1024
const MAX_EXTENSION_MESSAGE_BYTES = 16 * 1024 * 1024
const MAX_BATCH_COMMANDS = 50
const MAX_EVENT_BUFFER = 500
const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 120_000

function isLoopback(address) {
  return address === '::1' || (isIP(address) === 4 && address.startsWith('127.'))
}

function isLocalRequest(req) {
  const address = req.socket.remoteAddress || ''
  const host = /^(localhost|\[::1\]|127(?:\.\d{1,3}){3})(?::\d{1,5})?$/i.exec(req.headers.host || '')
  if (!host || req.headersDistinct?.host?.length > 1) return false
  const hostname = host[1].toLowerCase()
  const localHost = hostname === 'localhost' || hostname === '[::1]' || isLoopback(hostname)
  return localHost && isLoopback(address.replace(/^::ffff:/, ''))
}

function isExtensionOrigin(origin) {
  return typeof origin === 'string' && /^chrome-extension:\/\/[a-p]{32}$/.test(origin)
}

function writeJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

async function readJson(req, res, maxBytes = MAX_JSON_BYTES) {
  if (Number(req.headers['content-length']) > maxBytes) {
    res.setHeader('Connection', 'close')
    writeJson(res, 413, { ok: false, error: 'JSON body too large' })
    return null
  }
  return new Promise((resolve) => {
    const chunks = []
    let size = 0

    function onData(chunk) {
      size += chunk.length
      if (size > maxBytes) {
        req.off('data', onData)
        chunks.length = 0
        res.setHeader('Connection', 'close')
        writeJson(res, 413, { ok: false, error: 'JSON body too large' })
        resolve(null)
        return
      }
      chunks.push(chunk)
    }

    req.on('data', onData)
    req.once('close', () => resolve(null))
    req.once('error', () => resolve(null))
    req.once('end', () => {
      if (size > maxBytes) return
      try {
        const body = Buffer.concat(chunks).toString('utf8')
        const payload = JSON.parse(body || '{}')
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          throw new Error('expected an object')
        }
        resolve(payload)
      } catch (err) {
        writeJson(res, 400, { ok: false, error: `Invalid JSON: ${err.message}` })
        resolve(null)
      }
    })
  })
}

function writeBridgeError(res, error, legacy = false) {
  if (res.destroyed || res.writableEnded) return
  if (res.headersSent) {
    res.destroy()
    return
  }
  const expected = error instanceof BridgeError
  const message = expected ? error.message : 'Internal service error'
  const data = { ok: false, error: message }
  const code = expected ? error.code : 'internal_error'
  if (legacy) res.setHeader('X-Bridge-Error-Code', code)
  else data.code = code
  writeJson(res, expected ? error.status : 500, data)
}

export function startLocalService(options = {}) {
  const dotEnv = loadEnvFiles([join(__dirname, '..', '..', '.env'), join(process.cwd(), '.env')])
  const getEnv = createEnvGetter(dotEnv)

  const configuredHost = String(options.host ?? getEnv('PILOT_HOST', getEnv('BRIDGE_HOST', '127.0.0.1'))).toLowerCase()
  const HOST = configuredHost === 'localhost' ? '127.0.0.1' : configuredHost
  if (!isLoopback(HOST)) throw new Error('PILOT_HOST must be a loopback address')

  const rawPort = options.port !== undefined && options.port !== null && options.port !== ''
    ? options.port
    : getEnv('PILOT_PORT', getEnv('BRIDGE_PORT', '9236'))
  const PORT = Number(rawPort)
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
    throw new Error('Invalid PILOT_PORT')
  }

  const TOKEN = Buffer.from(String(options.token ?? getEnv('PILOT_TOKEN', getEnv('BRIDGE_TOKEN', ''))))
  const REQUEST_TIMEOUT_MS = Number(options.timeoutMs ?? getEnv('PILOT_TIMEOUT_MS', getEnv('REQUEST_TIMEOUT_MS', '60000')))
  if (!Number.isSafeInteger(REQUEST_TIMEOUT_MS) || REQUEST_TIMEOUT_MS < 1 || REQUEST_TIMEOUT_MS > 2_147_483_647) {
    throw new Error('Invalid PILOT_TIMEOUT_MS')
  }

  const MULTI_INSTANCE = options.multiInstance !== undefined
    ? Boolean(options.multiInstance)
    : (getEnv('PILOT_MULTI_INSTANCE') || getEnv('BRIDGE_MULTI_INSTANCE')) === '1'
  const SCREENCAST_ENABLED = options.screencast !== undefined
    ? Boolean(options.screencast)
    : (getEnv('PILOT_SCREENCAST') || getEnv('BRIDGE_SCREENCAST')) === '1'

  function resolveTimeoutMs(raw, fallback = REQUEST_TIMEOUT_MS) {
    const n = Number(raw)
    if (!Number.isFinite(n) || n <= 0) return fallback
    return Math.min(Math.max(Math.round(n), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS)
  }

  function isAuthorized(req) {
    if (!TOKEN.length) return true
    const header = req.headers['x-bridge-token']
    if (typeof header !== 'string' || req.headersDistinct?.['x-bridge-token']?.length > 1) return false
    const candidate = Buffer.from(header)
    return candidate.length === TOKEN.length && timingSafeEqual(candidate, TOKEN)
  }

  // ── 状态与事件环形缓冲 ──

  let eventSeq = 0
  const eventBuffer = []

  function pushCdpEvent(connection, envelope) {
    if (!envelope || typeof envelope !== 'object') return
    eventBuffer.push({
      seq: ++eventSeq,
      ts: Date.now(),
      instanceId: connection.instanceId,
      sessionId: envelope.sessionId ?? null,
      method: typeof envelope.method === 'string' ? envelope.method : '',
      params: envelope.params ?? {},
    })
    if (eventBuffer.length > MAX_EVENT_BUFFER) {
      eventBuffer.splice(0, eventBuffer.length - MAX_EVENT_BUFFER)
    }
  }

  const relay = new RelayConnections({
    multiInstance: MULTI_INSTANCE,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    onEvent(connection, envelope) {
      pushCdpEvent(connection, envelope)
      relayEvents.receive(connection, envelope)
    },
    onDisconnect(connection) {
      relayEvents.disconnect(connection)
      screencast.disconnect(connection)
    },
  })
  const screencast = new RelayScreencast(SCREENCAST_ENABLED, relay)
  const relayEvents = new RelayEvents((connection, event) => screencast.receive(connection, event))

  async function handleCdp(req, res, payload) {
    const started = performance.now()
    try {
      const requestId = setRequestId(req, res, payload.requestId)
      const suppliedRequestId = payload.requestId ?? req.headers['x-request-id']
      const connection = relay.route(payload.instanceId)
      const params = prepareCdp(payload, suppliedRequestId === undefined ? undefined : requestId)
      const timeoutMs = resolveTimeoutMs(payload.timeoutMs)
      const result = await relay.send(connection, params, { res, timeoutMs })
      if (!res.destroyed) {
        res.setHeader('Server-Timing', `cdp;dur=${(performance.now() - started).toFixed(1)}`)
        writeJson(res, 200, { ok: true, result })
      }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) res.setHeader('Server-Timing', `cdp;dur=${(performance.now() - started).toFixed(1)}`)
      writeBridgeError(res, error, true)
    }
  }

  async function handleCdpBatch(req, res, payload) {
    const commands = payload.commands
    if (!Array.isArray(commands) || commands.length === 0) {
      writeJson(res, 400, { ok: false, error: 'commands must be a non-empty array' })
      return
    }
    if (commands.length > MAX_BATCH_COMMANDS) {
      writeJson(res, 400, { ok: false, error: `commands length exceeds max (${MAX_BATCH_COMMANDS})` })
      return
    }
    const stopOnError = payload.stopOnError !== false
    const defaultInstanceId = payload.instanceId
    const defaultTaskId = payload.taskId
    const defaultEpoch = payload.epoch
    const defaultSessionId = payload.sessionId
    const defaultTimeoutMs = resolveTimeoutMs(payload.timeoutMs)
    const batchRequestId = setRequestId(req, res, payload.requestId)
    const started = performance.now()

    const results = []
    let failed = 0
    let stoppedAt = null

    for (let i = 0; i < commands.length; i++) {
      if (res.destroyed) break
      const cmd = commands[i]
      const stepStart = performance.now()
      if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd) || typeof cmd.method !== 'string' || !cmd.method.trim()) {
        failed++
        results.push({ index: i, method: cmd?.method ?? '', ok: false, error: 'Invalid command object or missing method', code: 'invalid_argument', durationMs: 0 })
        if (stopOnError) {
          stoppedAt = i
          break
        }
        continue
      }
      const merged = {
        method: cmd.method.trim(),
        params: cmd.params ?? {},
        sessionId: cmd.sessionId ?? defaultSessionId,
        instanceId: cmd.instanceId ?? defaultInstanceId,
        taskId: cmd.taskId ?? defaultTaskId,
        epoch: cmd.epoch ?? defaultEpoch,
        requestId: cmd.requestId ?? `${batchRequestId}-${i}`,
      }
      try {
        const connection = relay.route(merged.instanceId)
        const params = prepareCdp(merged, merged.requestId)
        const timeoutMs = resolveTimeoutMs(cmd.timeoutMs, defaultTimeoutMs)
        const result = await relay.send(connection, params, { res, timeoutMs })
        results.push({ index: i, method: merged.method, ok: true, result, durationMs: Math.round(performance.now() - stepStart) })
      } catch (error) {
        failed++
        const expected = error instanceof BridgeError
        results.push({
          index: i,
          method: merged.method,
          ok: false,
          error: expected ? error.message : 'Internal service error',
          code: expected ? error.code : 'internal_error',
          durationMs: Math.round(performance.now() - stepStart),
        })
        if (stopOnError) {
          stoppedAt = i
          break
        }
      }
    }

    if (!res.destroyed) {
      res.setHeader('Server-Timing', `cdp-batch;dur=${(performance.now() - started).toFixed(1)}`)
      writeJson(res, 200, {
        ok: failed === 0,
        total: commands.length,
        completed: results.length,
        failed,
        ...(stoppedAt !== null ? { stoppedAt } : {}),
        results,
      })
    }
  }

  const controlRoutes = new Map([
    ['/events/subscribe', (payload, res) => relayEvents.watch(relay.route(payload.instanceId), payload, res, true, writeJson)],
    ['/events/wait', (payload, res) => relayEvents.watch(relay.route(payload.instanceId), payload, res, false, writeJson)],
    ['/screencast/start', async (payload, res) => {
      const result = await screencast.start(payload, res)
      if (!res.destroyed) writeJson(res, 200, { ok: true, ...result })
    }],
    ['/screencast/stream', (payload, res) => screencast.stream(payload, res)],
    ['/screencast/stop', async (payload, res) => {
      const result = await screencast.stop(payload)
      if (!res.destroyed) writeJson(res, 200, { ok: true, ...result })
    }],
  ])

  let shuttingDown = false
  function shutdown() {
    if (shuttingDown) return
    shuttingDown = true
    console.error('\n[agent-browser-pilot] shutting down')
    relay.close()
    wss.close()
    server.close(() => process.exit(0))
    server.closeIdleConnections?.()
  }

  const server = createServer({ headersTimeout: 15_000, requestTimeout: 30_000 }, async (req, res) => {
    const origin = req.headers.origin
    if (!isLocalRequest(req) || (origin !== undefined && !isExtensionOrigin(origin))) {
      writeJson(res, 403, { ok: false, error: 'Forbidden' })
      return
    }
    res.setHeader('Vary', 'Origin')
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Bridge-Token, X-Request-Id')
      res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, X-Bridge-Error-Code, Server-Timing')
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname

    if (req.method === 'HEAD' && pathname === '/') {
      res.writeHead(200)
      res.end()
      return
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (!isAuthorized(req)) {
      writeJson(res, 401, { ok: false, error: 'Unauthorized' })
      return
    }

    if (req.method === 'GET' && pathname === '/health') {
      writeJson(res, 200, {
        ok: true,
        extensionConnected: relay.isConnected(),
        timestamp: Date.now(),
      })
      return
    }

    if (req.method === 'POST' && pathname === '/shutdown') {
      if (origin !== undefined) {
        writeJson(res, 403, { ok: false, error: 'Forbidden' })
        return
      }
      writeJson(res, 200, { ok: true, stopping: true })
      setImmediate(() => shutdown())
      return
    }

    if (req.method === 'GET' && pathname === '/instances') {
      writeJson(res, 200, {
        ok: true,
        multiInstance: MULTI_INSTANCE,
        screencastEnabled: SCREENCAST_ENABLED,
        instances: relay.status(connection => relayEvents.status(connection), connection => screencast.count(connection)),
      })
      return
    }

    if (req.method === 'POST' && pathname === '/cdp') {
      const payload = await readJson(req, res)
      if (payload && !res.destroyed) await handleCdp(req, res, payload)
      return
    }

    if (req.method === 'POST' && pathname === '/cdp/batch') {
      const payload = await readJson(req, res)
      if (payload && !res.destroyed) await handleCdpBatch(req, res, payload)
      return
    }

    if (req.method === 'GET' && pathname === '/events') {
      const since = Number(reqUrl.searchParams.get('since') || '0')
      const sessionId = reqUrl.searchParams.get('sessionId') || ''
      const method = reqUrl.searchParams.get('method') || ''
      const rawLimit = Number(reqUrl.searchParams.get('limit') || '100')
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.round(rawLimit), MAX_EVENT_BUFFER) : 100
      let filtered = eventBuffer
      if (Number.isFinite(since) && since > 0) filtered = filtered.filter(e => e.seq > since)
      if (sessionId) filtered = filtered.filter(e => e.sessionId === sessionId)
      if (method) filtered = filtered.filter(e => e.method === method)
      const events = filtered.slice(-limit)
      const cursor = eventSeq
      const buffered = eventBuffer.length
      if (reqUrl.searchParams.get('clear') === '1') eventBuffer.length = 0
      writeJson(res, 200, { ok: true, events, cursor, buffered })
      return
    }

    if (req.method === 'DELETE' && pathname === '/events') {
      const cleared = eventBuffer.length
      eventBuffer.length = 0
      writeJson(res, 200, { ok: true, cleared, cursor: eventSeq })
      return
    }

    const control = req.method === 'POST' ? controlRoutes.get(pathname) : undefined
    if (control) {
      const payload = await readJson(req, res, MAX_CONTROL_BYTES)
      if (!payload || res.destroyed) return
      try {
        setRequestId(req, res, payload.requestId)
        await control(payload, res)
      } catch (error) {
        writeBridgeError(res, error)
      }
      return
    }

    res.writeHead(404)
    res.end('Not Found')
  })

  const wss = new WebSocketServer({
    server,
    path: '/extension',
    maxPayload: MAX_EXTENSION_MESSAGE_BYTES,
    perMessageDeflate: false,
    verifyClient: ({ req }, done) => {
      done(isLocalRequest(req) && isExtensionOrigin(req.headers.origin), 403, 'Forbidden')
    },
  })

  wss.on('error', () => {})

  server.maxConnections = 512
  server.keepAliveTimeout = 30_000
  server.on('connection', socket => socket.setNoDelay(true))
  wss.on('connection', ws => relay.connect(ws))

  server.on('error', async (err) => {
    const hostname = HOST === '::1' ? '[::1]' : HOST
    if (err && err.code === 'EADDRINUSE') {
      try {
        const headers = TOKEN.length ? { 'X-Bridge-Token': TOKEN.toString('utf8') } : {}
        const r = await fetch(`http://${hostname}:${PORT}/health`, { headers, signal: AbortSignal.timeout(2000) })
        const data = await r.json().catch(() => null)
        if (r.ok && data?.ok === true) {
          console.error(`[agent-browser-pilot] relay already running on http://${hostname}:${PORT} (extensionConnected=${Boolean(data.extensionConnected)})`)
          process.exit(0)
        }
      } catch {}
      console.error(`[agent-browser-pilot] port ${PORT} is already in use by another process`)
      process.exit(1)
    }
    console.error('[agent-browser-pilot] server error:', err)
    process.exit(1)
  })

  server.listen(PORT, HOST, () => {
    const hostname = HOST === '::1' ? '[::1]' : HOST
    console.error(`[agent-browser-pilot] relay listening on http://${hostname}:${server.address().port}`)
    if (TOKEN.length) console.error('[agent-browser-pilot] token authentication enabled')
  })

  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)

  return { server, wss, relay, shutdown }
}
