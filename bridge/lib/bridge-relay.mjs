import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { BridgeError, MAX_BUFFERED_BYTES, WS_OPEN, isEpoch, isIdentifier, isObject, isTaskId, optional } from './bridge-protocol.mjs'

const MAX_INSTANCES = 8
const MAX_PENDING_COMMANDS = 64
const HEARTBEAT_MS = 30_000
const HELLO_TIMEOUT_MS = 1500

export function prepareCdp(payload, suppliedRequestId) {
  const params = payload.params || {}
  const taskId = optional(payload.taskId, isTaskId, 'taskId')
  const epoch = optional(payload.epoch, isEpoch, 'epoch')
  if (epoch !== undefined && !isObject(params)) {
    throw new BridgeError(400, 'invalid_argument', 'Expected object params when epoch is set')
  }
  if (epoch !== undefined && params.epoch !== undefined && params.epoch !== epoch) {
    throw new BridgeError(400, 'invalid_argument', 'Conflicting epoch')
  }
  if (taskId !== undefined && params.taskId !== undefined && params.taskId !== taskId) {
    throw new BridgeError(400, 'invalid_argument', 'Conflicting taskId')
  }
  return {
    method: payload.method || '',
    params: epoch === undefined ? params : { ...params, epoch },
    sessionId: payload.sessionId || undefined,
    taskId,
    epoch,
    requestId: suppliedRequestId,
  }
}

export class RelayConnections {
  constructor({ multiInstance, requestTimeoutMs, onEvent, onDisconnect }) {
    this.multiInstance = multiInstance
    this.requestTimeoutMs = requestTimeoutMs
    this.onEvent = onEvent
    this.onDisconnect = onDisconnect
    this.byId = new Map()
    this.candidate = null
    this.nextId = 1
    this.heartbeat = setInterval(() => this.checkHeartbeats(), HEARTBEAT_MS)
    this.heartbeat.unref()
  }

  checkHeartbeats() {
    for (const connection of this.byId.values()) {
      if (!connection.alive) {
        this.terminate(connection)
        continue
      }
      if (connection.ws.readyState === WS_OPEN) {
        connection.alive = false
        connection.ws.ping(undefined, false, error => {
          if (error) connection.ws.terminate()
        })
      }
    }
  }

  connect(ws) {
    ws.on('error', () => ws.terminate())
    const needsReplacement = this.multiInstance && this.byId.size >= MAX_INSTANCES
    if (needsReplacement && this.candidate) {
      ws.terminate()
      return
    }
    if (!this.multiInstance) {
      for (const previous of this.byId.values()) this.terminate(previous)
    }
    const connectionId = randomUUID()
    const connection = {
      connectionId,
      instanceId: `legacy-${connectionId}`,
      connectedAt: Date.now(),
      alive: true,
      announced: false,
      disconnected: false,
      capabilities: [],
      pending: new Map(),
      commands: { ok: 0, error: 0, timeout: 0, aborted: 0, disconnected: 0, lastDurationMs: null },
      ws,
    }
    if (needsReplacement) {
      this.candidate = connection
      connection.helloDeadline = setTimeout(() => this.terminate(connection), HELLO_TIMEOUT_MS)
    } else {
      this.byId.set(connection.instanceId, connection)
    }
    ws.on('pong', () => { connection.alive = true })
    ws.on('message', (data, isBinary) => {
      if (!isBinary && !connection.disconnected) this.receive(connection, data)
    })
    ws.once('close', () => this.remove(connection))
  }

  terminate(connection) {
    this.remove(connection)
    connection.ws.terminate()
  }

  clearCandidate(connection) {
    if (this.candidate !== connection) return
    clearTimeout(connection.helloDeadline)
    this.candidate = null
  }

  announce(connection, params) {
    if (connection.announced || !isObject(params) || !isIdentifier(params.instanceId) || params.instanceId.startsWith('legacy-')) return
    const previous = this.byId.get(params.instanceId)
    if (this.candidate === connection && !previous && this.byId.size >= MAX_INSTANCES) {
      this.terminate(connection)
      return
    }
    this.clearCandidate(connection)
    connection.announced = true
    if (previous) this.terminate(previous)
    this.byId.delete(connection.instanceId)
    connection.instanceId = params.instanceId
    if (Array.isArray(params.capabilities)) {
      connection.capabilities = [...new Set(params.capabilities.slice(0, 16).filter(isIdentifier))]
    }
    this.byId.set(connection.instanceId, connection)
  }

  receive(connection, data) {
    let msg
    try {
      msg = JSON.parse(data.toString())
    } catch {
      return
    }
    if (!isObject(msg)) return
    connection.alive = true
    if (msg.method === 'ping') {
      if (connection.ws.readyState === WS_OPEN && connection.ws.bufferedAmount < MAX_BUFFERED_BYTES) {
        connection.ws.send('{"method":"pong"}', error => {
          if (error) connection.ws.terminate()
        })
      }
      return
    }
    if (msg.method === 'extensionHello') {
      this.announce(connection, msg.params)
      return
    }
    if (this.candidate === connection) return
    if (msg.method === 'forwardCDPEvent') {
      this.onEvent(connection, msg.params)
      return
    }
    if (msg.method !== undefined || !Number.isSafeInteger(msg.id)) return
    const request = connection.pending.get(msg.id)
    if (!request) return
    if (Object.hasOwn(msg, 'error')) {
      const safeCode = typeof msg.errorCode === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(msg.errorCode)
      request.finish(new BridgeError(504, safeCode ? msg.errorCode : 'extension_error', String(msg.error)), 'error')
    } else {
      request.finish(null, 'ok', msg.result)
    }
  }

  isConnected() {
    for (const connection of this.byId.values()) if (connection.ws.readyState === WS_OPEN) return true
    return false
  }

  route(instanceId) {
    optional(instanceId, isIdentifier, 'instanceId')
    if (instanceId !== undefined) {
      const connection = this.byId.get(instanceId)
      if (connection?.ws.readyState === WS_OPEN) return connection
      throw new BridgeError(404, 'instance_unavailable', 'Extension instance not connected')
    }
    let selected
    for (const connection of this.byId.values()) {
      if (connection.ws.readyState !== WS_OPEN) continue
      if (selected) throw new BridgeError(409, 'instance_required', 'Multiple extension instances connected, specify instanceId')
      selected = connection
    }
    if (!selected) throw new BridgeError(503, 'extension_disconnected', 'Extension not connected')
    return selected
  }

  send(connection, params, { res, timeoutMs = this.requestTimeoutMs, critical = false } = {}) {
    if (connection.disconnected || connection.ws.readyState !== WS_OPEN) {
      return Promise.reject(new BridgeError(504, 'extension_disconnected', 'Extension disconnected'))
    }
    if (res?.destroyed) return Promise.reject(new BridgeError(504, 'client_disconnected', 'HTTP client disconnected'))
    // 为预览停止预留少量命令容量。
    const limit = critical ? MAX_PENDING_COMMANDS + 4 : MAX_PENDING_COMMANDS
    if (connection.pending.size >= limit || connection.ws.bufferedAmount >= MAX_BUFFERED_BYTES) {
      return Promise.reject(new BridgeError(429, 'extension_busy', 'Extension command queue full'))
    }
    const id = this.nextId++
    const started = performance.now()
    return new Promise((resolve, reject) => {
      function finish(error, outcome, result) {
        if (!connection.pending.delete(id)) return
        clearTimeout(timer)
        res?.off('close', onClose)
        connection.commands[outcome]++
        connection.commands.lastDurationMs = Math.round(performance.now() - started)
        if (error) reject(error)
        else resolve(result)
      }
      function onClose() {
        finish(new BridgeError(504, 'client_disconnected', 'HTTP client disconnected'), 'aborted')
      }
      const timer = setTimeout(() => {
        finish(new BridgeError(504, 'request_timeout', `Request timeout (${timeoutMs}ms)`), 'timeout')
      }, timeoutMs)
      res?.once('close', onClose)
      connection.pending.set(id, { finish })
      try {
        const message = JSON.stringify({ id, method: 'forwardCDPCommand', params, ts: Date.now() })
        connection.ws.send(message, error => {
          if (error) finish(new BridgeError(504, 'extension_send_failed', 'Failed to send extension command'), 'error')
        })
      } catch {
        finish(new BridgeError(504, 'extension_send_failed', 'Failed to send extension command'), 'error')
      }
    })
  }

  remove(connection) {
    if (connection.disconnected) return
    connection.disconnected = true
    this.clearCandidate(connection)
    if (this.byId.get(connection.instanceId) === connection) this.byId.delete(connection.instanceId)
    for (const request of connection.pending.values()) {
      request.finish(new BridgeError(504, 'extension_disconnected', 'Extension disconnected'), 'disconnected')
    }
    this.onDisconnect(connection)
  }

  status(countEvents, countPreviews) {
    return Array.from(this.byId.values(), connection => ({
      instanceId: connection.instanceId,
      connectionId: connection.connectionId,
      connectedAt: connection.connectedAt,
      connected: connection.ws.readyState === WS_OPEN,
      capabilities: connection.capabilities,
      pendingCommands: connection.pending.size,
      commands: connection.commands,
      events: countEvents(connection),
      activePreviews: countPreviews(connection),
    }))
  }

  close() {
    clearInterval(this.heartbeat)
    if (this.candidate) this.terminate(this.candidate)
    for (const connection of this.byId.values()) this.terminate(connection)
  }
}
