import {
  BridgeError, boundedInteger, hasTabScope, isEpoch, isHttpsUrl, isIdentifier, isMethod, isObject, isTabId,
  isTaskId, matchesScope, openNdjson, readScope, writeNdjson, writeRecord,
} from './bridge-protocol.mjs'

const MAX_EVENTS = 256
const MAX_HISTORY_BYTES = 2 * 1024 * 1024
const MAX_EVENT_BYTES = 64 * 1024
const MAX_EVENT_AGE_MS = 60_000
const MAX_SUBSCRIBERS = 64
const MAX_TAB_KEYS = 1536
const MAX_SOURCE_IDS = 512
const HEARTBEAT_MS = 10_000
const CLOSE_EVENTS = new Set(['Extension.tabRemoved', 'Target.detachedFromTarget', 'Relay.targetClosed'])
const TARGET_INFO_EVENTS = new Set(['Extension.tabDiscovered', 'Extension.tabUpdated', 'Target.attachedToTarget', 'Target.targetInfoChanged'])

function valid(value, validator) {
  return validator(value) ? value : undefined
}

function parseTabId(sessionId, targetId, supplied) {
  if (isTabId(supplied)) return supplied
  const match = /^(?:pilot|cb)-tab-\d+-(\d+)$/.exec(sessionId ?? '') || /^vtab-(\d+)$/.exec(targetId ?? '')
  return match ? valid(Number(match[1]), isTabId) : undefined
}

function keysFor({ sessionId, targetId, tabId }) {
  const keys = []
  if (sessionId !== undefined) keys.push(`session:${sessionId}`)
  if (targetId !== undefined) keys.push(`target:${targetId}`)
  if (tabId !== undefined) keys.push(`tab:${tabId}`)
  return keys
}

function normalize(state, envelope) {
  if (!isObject(envelope) || !isMethod(envelope.method)) return null
  const { method } = envelope
  let params = envelope.params === undefined ? {} : envelope.params
  if (!isObject(params)) return null
  // 整个任务的结束消息没有页面地址，只公开任务 ID 与有限的标签编号。
  const taskOnly = method === 'Relay.taskReleased' && isTaskId(envelope.taskId) && !hasTabScope(envelope)
  if (taskOnly) {
    params = Array.isArray(params.tabIds) ? { tabIds: params.tabIds.slice(0, 256).filter(isTabId) } : {}
  }
  const childLifecycle = (method === 'Target.attachedToTarget' || method === 'Target.detachedFromTarget') &&
    isIdentifier(envelope.sessionId) && isIdentifier(params.sessionId) && envelope.sessionId !== params.sessionId
  const closedTarget = CLOSE_EVENTS.has(method) && !childLifecycle
  const targetInfo = !childLifecycle && TARGET_INFO_EVENTS.has(method) && isObject(params.targetInfo) ? params.targetInfo : undefined
  const sessionId = valid(envelope.sessionId ?? (targetInfo || closedTarget ? params.sessionId : undefined), isIdentifier)
  const targetId = valid(envelope.targetId ?? targetInfo?.targetId ?? (closedTarget ? params.targetId : undefined), isIdentifier)
  const tabId = parseTabId(sessionId, targetId, envelope.tabId)
  const candidateKeys = keysFor({ sessionId, targetId, tabId })
  let previous
  for (const key of candidateKeys) {
    previous = state.tabs.get(key)
    if (previous) break
  }
  const record = {
    method, params,
    sessionId: sessionId ?? previous?.sessionId,
    targetId: targetId ?? previous?.targetId,
    tabId: tabId ?? previous?.tabId,
    taskId: valid(envelope.taskId, isTaskId),
    epoch: valid(envelope.epoch, isEpoch),
  }
  const keys = keysFor(record)
  const rootSession = !previous || !sessionId || sessionId.startsWith('pilot-tab-') || sessionId.startsWith('cb-tab-') || sessionId === previous.sessionId
  const mainFrame = rootSession && method === 'Page.frameNavigated' && isObject(params.frame) && !params.frame.parentId
  const observedUrl = mainFrame ? params.frame.url : targetInfo?.url ?? envelope.url
  const https = observedUrl === undefined ? previous?.https === true : isHttpsUrl(observedUrl)
  const changesContext = keys.length && observedUrl !== undefined && rootSession && method !== 'Page.screencastFrame' &&
    (previous?.https !== https || previous?.sessionId !== record.sessionId || previous?.targetId !== record.targetId || previous?.tabId !== record.tabId)
  if (closedTarget || changesContext) {
    for (const key of previous?.keys ?? []) if (state.tabs.get(key) === previous) state.tabs.delete(key)
  }
  if (changesContext && !closedTarget) {
    // 仅保留当前标签的地址政策与标识，任务归属必须由事件自身提供。
    const context = { keys, sessionId: record.sessionId, targetId: record.targetId, tabId: record.tabId, https }
    for (const key of keys) state.tabs.set(key, context)
    while (state.tabs.size > MAX_TAB_KEYS) state.tabs.delete(state.tabs.keys().next().value)
  }
  return {
    record, https, taskOnly, closedTarget,
    restrictedPage: observedUrl !== undefined && !https,
    previewId: valid(envelope.previewId, isIdentifier),
    eventId: valid(envelope.eventId, isIdentifier),
  }
}

function readFilter(payload) {
  const scope = readScope(payload)
  if (scope.taskId === undefined && !hasTabScope(scope)) {
    throw new BridgeError(400, 'filter_required', 'Specify taskId, sessionId, targetId or tabId')
  }
  const { methods } = payload
  if (methods !== undefined && (!Array.isArray(methods) || methods.length === 0 || methods.length > 32 || !methods.every(isMethod))) {
    throw new BridgeError(400, 'invalid_argument', 'Expected 1-32 exact CDP event methods')
  }
  const acceptedMethods = methods && new Set(methods)
  return event => (!acceptedMethods || acceptedMethods.has(event.method)) && matchesScope(scope, event)
}

function cursorFor(connection, sequence) {
  return `${connection.connectionId}:${sequence}`
}

function readCursor(connection, since, state) {
  if (since === undefined) return state.sequence
  const match = typeof since === 'string' && /^([a-f0-9-]{36}):(0|[1-9]\d{0,15})$/.exec(since)
  if (!match || !Number.isSafeInteger(Number(match[2]))) {
    throw new BridgeError(400, 'invalid_cursor', 'Invalid event cursor')
  }
  const sequence = Number(match[2])
  if (match[1] !== connection.connectionId || sequence < state.floor) {
    throw new BridgeError(409, 'cursor_expired', 'Event cursor no longer available')
  }
  if (sequence > state.sequence) throw new BridgeError(400, 'invalid_cursor', 'Event cursor is in the future')
  return sequence
}

function trimHistory(state, now) {
  while (state.history.length) {
    const first = state.history[0]
    if (state.history.length <= MAX_EVENTS && state.bytes <= MAX_HISTORY_BYTES && now - first.time <= MAX_EVENT_AGE_MS) break
    state.history.shift()
    state.bytes -= first.bytes
    state.floor = first.sequence
  }
}

export class RelayEvents {
  constructor(onNormalized) {
    this.states = new WeakMap()
    this.onNormalized = onNormalized
  }

  state(connection) {
    let state = this.states.get(connection)
    if (!state) {
      state = { sequence: 0, floor: 0, history: [], bytes: 0, dropped: 0, tabs: new Map(), seen: new Map(), subscribers: new Set() }
      this.states.set(connection, state)
    }
    return state
  }

  receive(connection, envelope) {
    const state = this.state(connection)
    const normalized = normalize(state, envelope)
    if (!normalized) return
    this.onNormalized(connection, normalized)
    const { record, eventId, https, taskOnly } = normalized
    if ((!https && !taskOnly) || record.method === 'Page.screencastFrame') return
    const time = Date.now()
    if (eventId && time - (state.seen.get(eventId) ?? 0) <= MAX_EVENT_AGE_MS) return
    const sequence = state.sequence + 1
    const event = { type: 'event', cursor: cursorFor(connection, sequence), instanceId: connection.instanceId, receivedAt: time, ...record }
    let line
    try {
      line = `${JSON.stringify(event)}\n`
    } catch {
      state.dropped++
      return
    }
    const bytes = Buffer.byteLength(line)
    if (bytes > MAX_EVENT_BYTES) {
      state.dropped++
      return
    }
    if (eventId) {
      state.seen.delete(eventId)
      state.seen.set(eventId, time)
      if (state.seen.size > MAX_SOURCE_IDS) state.seen.delete(state.seen.keys().next().value)
    }
    const entry = { sequence, event, line, bytes, time }
    state.sequence = sequence
    state.history.push(entry)
    state.bytes += bytes
    trimHistory(state, time)
    for (const subscriber of state.subscribers) subscriber.deliver(entry)
  }

  watch(connection, payload, res, streaming, writeJson) {
    const match = readFilter(payload)
    const timeoutMs = boundedInteger(payload.timeoutMs, 'timeoutMs', streaming ? 60_000 : 10_000, 1, 120_000)
    const state = this.state(connection)
    trimHistory(state, Date.now())
    const since = readCursor(connection, payload.since, state)
    if (state.subscribers.size >= MAX_SUBSCRIBERS) {
      throw new BridgeError(429, 'too_many_subscribers', 'Extension event subscriber limit reached')
    }
    let consumed = since
    const cursor = () => cursorFor(connection, consumed)
    const finish = (reason, write = true) => {
      state.subscribers.delete(subscriber)
      clearTimeout(timeout)
      clearInterval(heartbeat)
      res.off('close', clientClosed)
      res.off('drain', pump)
      if (!write || res.destroyed || res.writableEnded) return
      if (streaming) {
        if (writeRecord(res, { type: 'end', reason, cursor: cursor() })) res.end()
      } else if (reason === 'timeout') {
        writeJson(res, 200, { ok: true, event: null, reason, cursor: cursor() })
      } else {
        writeJson(res, 503, { ok: false, error: 'Extension disconnected', code: reason, cursor: cursor() })
      }
    }
    const clientClosed = () => finish('client_closed', false)
    const pump = () => {
      if (consumed < state.floor) {
        finish('cursor_expired')
        return
      }
      for (const entry of state.history) {
        if (res.writableNeedDrain || !state.subscribers.has(subscriber)) return
        if (entry.sequence > consumed) deliver(entry)
      }
    }
    const deliver = entry => {
      consumed = entry.sequence
      if (!match(entry.event)) return
      if (streaming) {
        if (!writeNdjson(res, entry.line, entry.bytes)) finish('client_closed', false)
      } else {
        finish('matched', false)
        if (!res.destroyed) writeJson(res, 200, { ok: true, event: entry.event, cursor: entry.event.cursor })
      }
    }
    const subscriber = {
      finish,
      deliver(entry) {
        if (streaming && res.writableNeedDrain) return
        if (entry.sequence === consumed + 1) deliver(entry)
        else pump()
      },
    }
    if (streaming && !openNdjson(res)) return
    if (res.destroyed) return
    const timeout = setTimeout(() => finish('timeout'), timeoutMs)
    const heartbeat = streaming ? setInterval(() => {
      if (!res.writableNeedDrain && !writeRecord(res, { type: 'heartbeat', cursor: cursor() })) finish('client_closed', false)
    }, HEARTBEAT_MS) : undefined
    state.subscribers.add(subscriber)
    res.once('close', clientClosed)
    if (streaming) {
      res.on('drain', pump)
      if (!writeRecord(res, { type: 'ready', instanceId: connection.instanceId, cursor: cursor() })) {
        finish('client_closed', false)
        return
      }
    }
    pump()
  }

  status(connection) {
    const state = this.state(connection)
    trimHistory(state, Date.now())
    return { buffered: state.history.length, bytes: state.bytes, subscribers: state.subscribers.size, dropped: state.dropped }
  }

  disconnect(connection) {
    const state = this.states.get(connection)
    if (!state) return
    for (const subscriber of state.subscribers) subscriber.finish('extension_disconnected')
    this.states.delete(connection)
  }
}
