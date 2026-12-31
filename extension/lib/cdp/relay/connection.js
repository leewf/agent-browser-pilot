import { RelayState, STATE_UI, DEFAULT_CONTROL_PORT, RELAY_PORT_OFFSET, clampPort, computeRelayPort } from '../../constants.js'
import { setIconWithDot } from '../../icon-badge.js'
import { createLogger } from '../../logger.js'

const log = createLogger('relay')
const WS_CONNECT_TIMEOUT = 5_000
const PREFLIGHT_TIMEOUT = 2_000
const MAX_RECONNECT_ATTEMPTS = 5
const RECONNECT_BUDGET_MS = 5 * 60_000
const HEARTBEAT_TIMEOUT_MS = 75_000
const STABLE_CONNECTION_MS = 60_000
const DISCONNECT_NOTIFY_DELAY_MIN = 5 / 60

const ALARM_KEEP_ALIVE = 'relayKeepAlive'
const ALARM_RECONNECT = 'relayReconnect'
const ALARM_DISCONNECT_NOTIFY = 'relayDisconnectNotify'
const RECOVERY_KEY = 'pilot_relayRecovery'
const INSTANCE_KEY = 'pilot_relayInstanceId'

const LOG_BUFFER_MAX = 200
const logRing = new Array(LOG_BUFFER_MAX)
let logHead = 0
let logCount = 0

function pushLog(direction, method, detail) {
  logRing[logHead] = { ts: Date.now(), dir: direction, method, detail }
  logHead = (logHead + 1) % LOG_BUFFER_MAX
  if (logCount < LOG_BUFFER_MAX) logCount++
}

export function getLogBuffer(limit = 100) {
  const n = Math.min(limit, logCount)
  const result = new Array(n)
  let idx = (logHead - n + LOG_BUFFER_MAX) % LOG_BUFFER_MAX
  for (let i = 0; i < n; i++) {
    result[i] = logRing[idx]
    idx = (idx + 1) % LOG_BUFFER_MAX
  }
  return result
}

let state = RelayState.DISABLED

function setState(newState) {
  state = newState
  const ui = STATE_UI[newState]
  void setIconWithDot(ui.dotColor).catch(() => {})
  void chrome.action.setTitle({ title: ui.title })
  void chrome.storage.local.set({ _relayState: newState })
}

export function getRelayState() {
  return state
}

async function getControlPort() {
  const stored = await chrome.storage.local.get(['controlPort', 'relayPort'])
  const raw = Number.parseInt(String(stored.controlPort || ''), 10)
  if (Number.isFinite(raw) && raw > 0 && raw <= 65535) return raw
  const relayRaw = Number.parseInt(String(stored.relayPort || ''), 10)
  if (Number.isFinite(relayRaw) && relayRaw > 0 && relayRaw <= 65535) {
    const inferred = clampPort(relayRaw - RELAY_PORT_OFFSET)
    void chrome.storage.local.set({ controlPort: inferred })
    return inferred
  }
  return DEFAULT_CONTROL_PORT
}

export async function setRelayEnabled(enabled) {
  await chrome.storage.local.set({ relayEnabled: enabled })
}

export async function isRelayEnabled() {
  const stored = await chrome.storage.local.get(['relayEnabled'])
  return stored.relayEnabled === true
}

let relayWs = null
let connectionAttempt = null
let connectAbortCtrl = null
let connectedAbortCtrl = null
let generation = 0
let openedAt = 0
let lastInboundAt = 0
let debuggerListenersInstalled = false
let shutdownWork = Promise.resolve()
let disableWork = null

const emptyRecovery = () => ({ startedAt: 0, attempts: 0, retryAt: 0, exhausted: false })
let recovery = emptyRecovery()
let recoveryReady
let recoveryWrite = Promise.resolve()
let instanceIdPromise

let callbacks = {
  capabilities: [],
  onMessage: async () => null,
  onShutdown: async (_reason) => {},
  onConnected: () => {},
  onNotice: (_kind) => {},
  installDebuggerListeners: () => {},
}

export function initRelay(cbs) {
  callbacks = { ...callbacks, ...cbs }
}

export function isRelayConnected() {
  return relayWs !== null && relayWs.readyState === WebSocket.OPEN
}

export function isRelayActive() {
  return isRelayConnected() || connectionAttempt !== null
}

export function isReconnecting() {
  return recovery.retryAt !== 0
}

function sendOnSocket(ws, payload) {
  if (!ws || ws !== relayWs || ws.readyState !== WebSocket.OPEN) throw new Error('Relay not connected')
  pushLog('↑', payload.method || `id:${payload.id}`, payload.params?.method || payload.error || '')
  ws.send(JSON.stringify(payload))
}

export function sendToRelay(payload) {
  sendOnSocket(relayWs, payload)
}

export function trySendToRelay(payload) {
  try { sendToRelay(payload) } catch (err) { log.debug('发送中继消息失败:', err) }
}

async function getInstanceId() {
  if (!instanceIdPromise) {
    instanceIdPromise = (async () => {
      const stored = await chrome.storage.local.get(INSTANCE_KEY)
      if (typeof stored[INSTANCE_KEY] === 'string' && stored[INSTANCE_KEY]) return stored[INSTANCE_KEY]
      const instanceId = crypto.randomUUID()
      await chrome.storage.local.set({ [INSTANCE_KEY]: instanceId })
      return instanceId
    })().catch((error) => {
      instanceIdPromise = null
      throw error
    })
  }
  return instanceIdPromise
}

function loadRecovery() {
  if (!recoveryReady) {
    const startedGeneration = generation
    recoveryReady = (async () => {
      const stored = await chrome.storage.session.get(RECOVERY_KEY)
      const saved = stored?.[RECOVERY_KEY]
      if (generation === startedGeneration && Number.isSafeInteger(saved?.attempts) &&
          Number.isFinite(saved.startedAt) && Number.isFinite(saved.retryAt)) {
        recovery = { ...saved }
        if (recovery.exhausted) void chrome.alarms.clear(ALARM_KEEP_ALIVE)
      }
    })().catch((err) => log.warn('读取重连状态失败:', err))
  }
  return recoveryReady
}

function saveRecovery() {
  const value = { ...recovery }
  const write = () => chrome.storage.session.set({ [RECOVERY_KEY]: value })
  recoveryWrite = recoveryWrite.then(write, write)
  void recoveryWrite.catch((err) => log.warn('保存重连状态失败:', err))
  return recoveryWrite
}

export function ensureKeepAliveAlarm() {
  if (!recovery.exhausted) chrome.alarms.create(ALARM_KEEP_ALIVE, { periodInMinutes: 0.5 })
}

function resetRecovery() {
  recovery = emptyRecovery()
  void chrome.alarms.clear(ALARM_RECONNECT)
  return saveRecovery()
}

function budgetExpired(now) {
  return recovery.startedAt !== 0 && now - recovery.startedAt >= RECONNECT_BUDGET_MS
}

function exhaustRecovery() {
  const firstExhaustion = !recovery.exhausted
  recovery.retryAt = 0
  recovery.exhausted = true
  void saveRecovery()
  void chrome.alarms.clear(ALARM_RECONNECT)
  void chrome.alarms.clear(ALARM_KEEP_ALIVE)
  void chrome.alarms.clear(ALARM_DISCONNECT_NOTIFY)
  if (firstExhaustion) callbacks.onNotice?.('exhausted')
}

function scheduleReconnect() {
  if (recovery.exhausted || recovery.retryAt || isRelayConnected()) return
  const now = Date.now()
  if (budgetExpired(now) || recovery.attempts >= MAX_RECONNECT_ATTEMPTS) {
    exhaustRecovery()
    return
  }
  if (!recovery.startedAt) recovery.startedAt = now
  const delay = 500 * 2 ** recovery.attempts
  const jitter = Math.floor(Math.random() * Math.min(delay, 1000))
  recovery.retryAt = Math.min(now + Math.max(1_000, delay + jitter), recovery.startedAt + RECONNECT_BUDGET_MS)
  void saveRecovery()
  chrome.alarms.create(ALARM_RECONNECT, { when: recovery.retryAt })
}

async function reconnectFromAlarm() {
  await loadRecovery()
  if (!recovery.retryAt || recovery.exhausted || isRelayConnected()) return
  if (Date.now() < recovery.retryAt) {
    chrome.alarms.create(ALARM_RECONNECT, { when: recovery.retryAt })
    return
  }
  if (budgetExpired(Date.now())) {
    exhaustRecovery()
    return
  }
  recovery.retryAt = 0
  recovery.attempts++
  // 在发起网络请求前写入预算，并立即占用连接槽，避免其他唤醒入口重复调度。
  await startAttempt(saveRecovery().catch(() => {}))
}

async function heartbeat() {
  await loadRecovery()
  if (!isRelayConnected()) {
    if (recovery.retryAt && Date.now() >= recovery.retryAt) return reconnectFromAlarm()
    await connectAndAttach()
    return
  }
  const ws = relayWs
  if (Date.now() - lastInboundAt >= HEARTBEAT_TIMEOUT_MS) {
    relayClosed(ws, 'heartbeat timeout')
    return
  }
  try { sendOnSocket(ws, { method: 'ping' }) } catch { relayClosed(ws, 'heartbeat send failed') }
}

export function handleConnectionAlarm(alarmName) {
  if (alarmName === ALARM_RECONNECT) {
    void reconnectFromAlarm().catch((err) => log.warn('自动重连失败:', err))
    return true
  }
  if (alarmName === ALARM_KEEP_ALIVE) {
    void heartbeat().catch((err) => log.warn('心跳处理失败:', err))
    return true
  }
  if (alarmName === ALARM_DISCONNECT_NOTIFY) {
    if (state === RelayState.DISCONNECTED && !recovery.exhausted) {
      callbacks.onNotice?.('reconnecting')
    }
    return true
  }
  return false
}

function closeSocket(ws) {
  if (!ws) return
  ws.onmessage = ws.onclose = ws.onerror = null
  try { ws.close() } catch { /* Socket may already be closed. */ }
}

async function openSocket(port, signal) {
  const httpBase = `http://127.0.0.1:${port}`
  const preflightCtrl = new AbortController()
  const abortPreflight = () => preflightCtrl.abort()
  const preflightTimer = setTimeout(abortPreflight, PREFLIGHT_TIMEOUT)
  signal.addEventListener('abort', abortPreflight, { once: true })
  try {
    signal.throwIfAborted()
    await fetch(`${httpBase}/`, { method: 'HEAD', signal: preflightCtrl.signal })
  } finally {
    clearTimeout(preflightTimer)
    signal.removeEventListener('abort', abortPreflight)
  }
  signal.throwIfAborted()

  const ws = new WebSocket(`ws://127.0.0.1:${port}/extension`)
  try {
    await new Promise((resolve, reject) => {
      const complete = (error) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abortConnect)
        if (error) reject(error)
        else resolve()
      }
      const abortConnect = () => complete(new Error('Connection cancelled'))
      const timer = setTimeout(() => complete(new Error('WebSocket connect timeout')), WS_CONNECT_TIMEOUT)
      signal.addEventListener('abort', abortConnect, { once: true })
      ws.onopen = () => complete()
      ws.onerror = () => complete(new Error('WebSocket connect failed'))
      ws.onclose = (event) => complete(new Error(`WebSocket closed (${event.code} ${event.reason || 'no reason'})`))
    })
    signal.throwIfAborted()
    return ws
  } catch (err) {
    closeSocket(ws)
    throw err
  } finally {
    ws.onopen = null
  }
}

function queueShutdown(reason) {
  shutdownWork = shutdownWork.then(() => callbacks.onShutdown(reason)).catch((err) => {
    log.warn('清理中继状态失败:', reason, err)
  })
  return shutdownWork
}

function relayClosed(ws, reason) {
  if (relayWs !== ws) return
  log.info('中继连接已断开:', reason)
  relayWs = null
  connectedAbortCtrl?.abort()
  connectedAbortCtrl = null
  closeSocket(ws)
  const closedGeneration = generation
  void queueShutdown('connectionLost')
  setState(RelayState.DISCONNECTED)
  chrome.alarms.create(ALARM_DISCONNECT_NOTIFY, { delayInMinutes: DISCONNECT_NOTIFY_DELAY_MIN })
  void (async () => {
    await loadRecovery()
    if (await isRelayEnabled() && generation === closedGeneration) scheduleReconnect()
  })().catch((err) => log.warn('安排重连失败:', err))
}

async function onRelayMessage(ws, text, ready) {
  if (ws !== relayWs) return
  let msg
  try { msg = JSON.parse(text) } catch { return }
  if (!msg || typeof msg !== 'object') return
  lastInboundAt = Date.now()
  if ((recovery.startedAt || recovery.exhausted) && lastInboundAt - openedAt >= STABLE_CONNECTION_MS) {
    void resetRecovery()
  }

  const reply = (payload) => {
    if (ws !== relayWs || ws.readyState !== WebSocket.OPEN) return
    try { sendOnSocket(ws, payload) } catch (err) { log.debug('发送中继响应失败:', err) }
  }
  if (msg.method === 'ping') {
    reply({ method: 'pong' })
    return
  }
  if (typeof msg.id !== 'number' || msg.method !== 'forwardCDPCommand') return
  const messageExpireMs = 130_000
  if (typeof msg.ts === 'number' && Date.now() - msg.ts > messageExpireMs) {
    reply({ id: msg.id, error: `Message expired (age ${Date.now() - msg.ts}ms > ${messageExpireMs}ms)` })
    return
  }
  await ready
  if (ws !== relayWs) return
  if (typeof msg.ts === 'number' && Date.now() - msg.ts > messageExpireMs) {
    reply({ id: msg.id, error: 'Message expired during relay initialization' })
    return
  }
  pushLog('↓', msg.method, msg.params?.method || '')
  try {
    const result = await callbacks.onMessage(msg, connectedAbortCtrl?.signal)
    reply({ id: msg.id, result })
  } catch (err) {
    reply({ id: msg.id, error: err instanceof Error ? err.message : String(err), errorCode: err?.code })
  }
}

async function startAttempt(retryRecorded) {
  if (disableWork) return false
  if (connectionAttempt) return connectionAttempt
  if (isRelayConnected()) return true
  const attemptGeneration = generation
  const controller = new AbortController()
  connectAbortCtrl = controller
  let candidate

  const pending = (async () => {
    await loadRecovery()
    await retryRecorded
    if (!(await isRelayEnabled()) || attemptGeneration !== generation) return false
    if (recovery.exhausted || recovery.retryAt) return false
    if (recovery.startedAt && !retryRecorded) {
      scheduleReconnect()
      return false
    }
    if (budgetExpired(Date.now())) {
      exhaustRecovery()
      return false
    }
    setState(RelayState.DISCONNECTED)
    const deadlineTimer = recovery.startedAt ? setTimeout(() => controller.abort(),
      Math.max(0, recovery.startedAt + RECONNECT_BUDGET_MS - Date.now())) : null
    try {
      await shutdownWork
      controller.signal.throwIfAborted()
      const [controlPort, instanceId] = await Promise.all([getControlPort(), getInstanceId()])
      candidate = await openSocket(computeRelayPort(controlPort), controller.signal)
      controller.signal.throwIfAborted()
      relayWs = candidate
      connectedAbortCtrl = new AbortController()
      openedAt = lastInboundAt = Date.now()
      if (!debuggerListenersInstalled) {
        callbacks.installDebuggerListeners()
        debuggerListenersInstalled = true
      }
      const ws = candidate
      const ready = Promise.resolve().then(() => {
        if (ws === relayWs) return callbacks.onConnected()
      }).catch((err) => log.warn('初始化中继连接失败:', err))
      ws.onmessage = (event) => void onRelayMessage(ws, String(event.data || ''), ready)
      ws.onclose = () => relayClosed(ws, 'closed')
      ws.onerror = () => relayClosed(ws, 'error')
      sendOnSocket(ws, { method: 'extensionHello', params: { instanceId, capabilities: callbacks.capabilities } })
      void chrome.alarms.clear(ALARM_DISCONNECT_NOTIFY)
      ensureKeepAliveAlarm()
      setState(RelayState.CONNECTED)
      return true
    } catch (err) {
      if (relayWs === candidate && candidate) {
        relayWs = null
        connectedAbortCtrl?.abort()
        connectedAbortCtrl = null
      }
      closeSocket(candidate)
      if (attemptGeneration !== generation) return false
      if (controller.signal.aborted) {
        exhaustRecovery()
      } else {
        log.warn('建立中继连接失败:', err)
        scheduleReconnect()
      }
      return false
    } finally {
      clearTimeout(deadlineTimer)
    }
  })()
  connectionAttempt = pending
  try {
    return await pending
  } finally {
    if (connectionAttempt === pending) connectionAttempt = null
    if (connectAbortCtrl === controller) connectAbortCtrl = null
  }
}

export function connectAndAttach() {
  return startAttempt()
}

export async function disconnect() {
  if (disableWork) return disableWork
  generation++
  const ws = relayWs
  relayWs = null
  connectAbortCtrl?.abort()
  connectAbortCtrl = null
  connectedAbortCtrl?.abort()
  connectedAbortCtrl = null
  connectionAttempt = null
  closeSocket(ws)
  void chrome.alarms.clear(ALARM_KEEP_ALIVE)
  void chrome.alarms.clear(ALARM_DISCONNECT_NOTIFY)
  setState(RelayState.DISABLED)
  const pending = Promise.all([setRelayEnabled(false), resetRecovery(), queueShutdown('disabled')])
  disableWork = pending
  try {
    await pending
  } finally {
    if (disableWork === pending) disableWork = null
  }
}

export async function toggle() {
  if (state !== RelayState.DISABLED) return disconnect()
  if (disableWork) await disableWork
  const toggleGeneration = ++generation
  await loadRecovery()
  if (toggleGeneration !== generation) return
  await Promise.all([setRelayEnabled(true), resetRecovery()])
  if (toggleGeneration !== generation) return
  ensureKeepAliveAlarm()
  setState(RelayState.DISCONNECTED)
  if (!(await connectAndAttach()) && toggleGeneration === generation && isReconnecting()) {
    callbacks.onNotice?.('connect_failed')
  }
}

export async function reconnectNow() {
  if (disableWork) await disableWork
  const reconnectGeneration = ++generation
  await loadRecovery()
  if (reconnectGeneration !== generation) return false
  await Promise.all([setRelayEnabled(true), resetRecovery()])
  if (reconnectGeneration !== generation) return false
  ensureKeepAliveAlarm()
  setState(RelayState.DISCONNECTED)
  const ok = await connectAndAttach()
  if (!ok && reconnectGeneration === generation && isReconnecting()) {
    callbacks.onNotice?.('connect_failed')
  }
  return ok
}

export async function initFromStorage() {
  const startedGeneration = generation
  await loadRecovery()
  if (await isRelayEnabled() && startedGeneration === generation && !isRelayActive()) {
    ensureKeepAliveAlarm()
    setState(RelayState.DISCONNECTED)
  }
}
