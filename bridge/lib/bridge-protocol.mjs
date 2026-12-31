import { randomUUID } from 'node:crypto'

export const WS_OPEN = 1
export const MAX_BUFFERED_BYTES = 512 * 1024

export class BridgeError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isIdentifier(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]{0,127}$/.test(value)
}

export function isTaskId(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value &&
    Buffer.byteLength(value) <= 256 && !/[\x00-\x1f\x7f]/.test(value)
}

export function isMethod(value) {
  return typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9]{0,39}\.[a-zA-Z][a-zA-Z0-9]{0,79}$/.test(value)
}

export function isTabId(value) {
  return Number.isSafeInteger(value) && value > 0
}

export function isEpoch(value) {
  return Number.isSafeInteger(value) && value >= 0
}

export function isHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) return false
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

export function optional(value, validator, field) {
  if (value !== undefined && !validator(value)) {
    throw new BridgeError(400, 'invalid_argument', `Invalid ${field}`)
  }
  return value
}

export function boundedInteger(value, field, fallback, min, max) {
  if (value === undefined) return fallback
  return optional(value, item => Number.isSafeInteger(item) && item >= min && item <= max, field)
}

export function readScope(payload) {
  return {
    taskId: optional(payload.taskId, isTaskId, 'taskId'),
    sessionId: optional(payload.sessionId, isIdentifier, 'sessionId'),
    targetId: optional(payload.targetId, isIdentifier, 'targetId'),
    tabId: optional(payload.tabId, isTabId, 'tabId'),
    epoch: optional(payload.epoch, isEpoch, 'epoch'),
  }
}

export function hasTabScope(scope) {
  return scope.sessionId !== undefined || scope.targetId !== undefined || scope.tabId !== undefined
}

export function matchesScope(scope, event) {
  return Object.entries(scope).every(([field, value]) => value === undefined || event[field] === value)
}

export function setRequestId(req, res, supplied) {
  const provided = supplied ?? req.headers['x-request-id']
  const requestId = provided === undefined ? randomUUID() : optional(provided, isIdentifier, 'requestId')
  res.setHeader('X-Request-Id', requestId)
  return requestId
}

export function openNdjson(res) {
  if (res.destroyed) return false
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Content-Type-Options': 'nosniff',
    'X-Accel-Buffering': 'no',
  })
  res.flushHeaders()
  return true
}

export function writeNdjson(res, line, bytes) {
  if (res.destroyed || res.writableEnded) return false
  const size = bytes ?? Buffer.byteLength(line)
  if (res.writableLength + size > MAX_BUFFERED_BYTES) {
    res.destroy()
    return false
  }
  res.write(line)
  return true
}

export function writeRecord(res, record) {
  return writeNdjson(res, `${JSON.stringify(record)}\n`)
}
