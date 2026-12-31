import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import {
  BridgeError, boundedInteger, hasTabScope, isIdentifier, isObject, isTaskId, matchesScope,
  openNdjson, optional, readScope, writeRecord,
} from './bridge-protocol.mjs'

const ATTACH_TIMEOUT_MS = 5000
const COMMAND_TIMEOUT_MS = 5000
const MAX_FRAME_DATA = 384 * 1024
const MAX_FRAME_IDS = 32
const FRAME_METADATA = ['offsetTop', 'pageScaleFactor', 'deviceWidth', 'deviceHeight', 'scrollOffsetX', 'scrollOffsetY', 'timestamp']

function sharesTarget(a, b) {
  return ['sessionId', 'targetId', 'tabId'].some(key => a[key] !== undefined && a[key] === b[key])
}

function settingsFor(payload) {
  return {
    format: optional(payload.format, value => value === 'jpeg' || value === 'png', 'format') ?? 'jpeg',
    quality: boundedInteger(payload.quality, 'quality', 55, 1, 100),
    maxWidth: boundedInteger(payload.maxWidth, 'maxWidth', 800, 32, 1280),
    maxHeight: boundedInteger(payload.maxHeight, 'maxHeight', 600, 32, 960),
    everyNthFrame: boundedInteger(payload.everyNthFrame, 'everyNthFrame', 1, 1, 30),
    ttlMs: boundedInteger(payload.ttlMs, 'ttlMs', 30_000, 1000, 120_000),
    maxFps: boundedInteger(payload.maxFps, 'maxFps', 2, 1, 10),
  }
}

function frameMetadata(value) {
  const metadata = {}
  if (isObject(value)) {
    for (const field of FRAME_METADATA) if (Number.isFinite(value[field])) metadata[field] = value[field]
  }
  return metadata
}

export class RelayScreencast {
  constructor(enabled, relay) {
    this.enabled = enabled
    this.relay = relay
    this.previews = new Map()
    this.byConnection = new Map()
  }

  requireEnabled() {
    if (!this.enabled) throw new BridgeError(403, 'screencast_disabled', 'Screencast preview disabled')
  }

  async start(payload, res) {
    this.requireEnabled()
    const scope = readScope(payload)
    if (!scope.taskId || scope.epoch === undefined || !hasTabScope(scope)) {
      throw new BridgeError(400, 'scope_required', 'Screencast requires taskId, epoch and sessionId, targetId or tabId')
    }
    const settings = settingsFor(payload)
    const connection = this.relay.route(payload.instanceId)
    if (!connection.capabilities.includes('screencast')) {
      throw new BridgeError(409, 'screencast_unsupported', 'Extension instance does not support screencast preview')
    }
    if (this.byConnection.has(connection)) {
      throw new BridgeError(409, 'preview_active', 'Extension instance already has a preview')
    }
    const preview = {
      id: randomUUID(), connection, scope, settings, active: false, response: null,
      expiresAt: Date.now() + settings.ttlMs,
      lastFrameAt: -Infinity, frameIds: new Set(),
    }
    this.previews.set(preview.id, preview)
    this.byConnection.set(connection, preview)
    preview.expiration = setTimeout(() => { void this.release(preview, 'expired') }, settings.ttlMs)
    try {
      const result = await this.send(preview, 'start', res)
      if (!isObject(result) || result.previewId !== preview.id) {
        throw new BridgeError(504, 'invalid_preview_response', 'Extension did not confirm preview lease')
      }
      if (!this.previews.has(preview.id)) {
        throw new BridgeError(409, 'preview_released', 'Preview expired or was released during startup')
      }
      const canonical = readScope({ ...result, taskId: scope.taskId })
      if (canonical.epoch !== undefined && canonical.epoch !== scope.epoch) {
        throw new BridgeError(409, 'preview_epoch_mismatch', 'Preview lease epoch changed during startup')
      }
      for (const [field, value] of Object.entries(canonical)) {
        if (value !== undefined) preview.scope[field] = value
      }
      preview.active = true
      preview.attachTimeout = setTimeout(() => { void this.release(preview, 'no_stream') }, ATTACH_TIMEOUT_MS)
      return { previewId: preview.id, instanceId: connection.instanceId, expiresAt: preview.expiresAt }
    } catch (error) {
      void this.release(preview, 'startup_failed')
      throw error
    }
  }

  send(preview, action, res) {
    const { scope, id, connection, settings } = preview
    const params = { previewId: id, targetId: scope.targetId, tabId: scope.tabId, epoch: scope.epoch }
    if (action === 'start') Object.assign(params, settings)
    return this.relay.send(connection, {
      method: action === 'start' ? 'Extension.startScreencast' : 'Extension.stopScreencast',
      params,
      taskId: scope.taskId,
      sessionId: scope.sessionId,
      epoch: scope.epoch,
    }, { res, timeoutMs: COMMAND_TIMEOUT_MS, critical: action === 'stop' })
  }

  find(payload) {
    this.requireEnabled()
    const previewId = optional(payload.previewId, isIdentifier, 'previewId')
    const taskId = optional(payload.taskId, isTaskId, 'taskId')
    if (!previewId || !taskId) throw new BridgeError(400, 'scope_required', 'Specify previewId and taskId')
    const preview = this.previews.get(previewId)
    if (preview?.scope.taskId === taskId) return preview
    throw new BridgeError(404, 'preview_unavailable', 'Preview lease not found')
  }

  stream(payload, res) {
    const preview = this.find(payload)
    if (!preview.active || preview.response) throw new BridgeError(409, 'preview_unavailable', 'Preview not ready or already streaming')
    if (!openNdjson(res)) return
    clearTimeout(preview.attachTimeout)
    preview.response = res
    preview.onClose = () => { void this.release(preview, 'client_closed') }
    res.once('close', preview.onClose)
    if (!writeRecord(res, { type: 'ready', previewId: preview.id, expiresAt: preview.expiresAt, format: preview.settings.format })) {
      void this.release(preview, 'client_closed')
    }
  }

  async stop(payload) {
    const preview = this.find(payload)
    const confirmed = await this.release(preview, 'stopped')
    return { previewId: preview.id, confirmed }
  }

  async release(preview, reason) {
    if (!this.previews.delete(preview.id)) return false
    clearTimeout(preview.expiration)
    clearTimeout(preview.attachTimeout)
    const res = preview.response
    if (res) {
      res.off('close', preview.onClose)
      if (writeRecord(res, { type: 'end', previewId: preview.id, reason })) res.end()
    }
    if (preview.connection.disconnected) {
      this.byConnection.delete(preview.connection)
      return false
    }
    try {
      await this.send(preview, 'stop')
      return true
    } catch {
      // 扩展侧 TTL 在命令超时或连接丢失时兜底。
      return false
    } finally {
      if (this.byConnection.get(preview.connection) === preview) this.byConnection.delete(preview.connection)
    }
  }

  receive(connection, { record, https, previewId, eventId, closedTarget, restrictedPage }) {
    const preview = this.byConnection.get(connection)
    if (!preview || !this.previews.has(preview.id)) return
    const sameTask = record.taskId !== undefined && record.taskId === preview.scope.taskId
    const scoped = hasTabScope(record)
    const sameTarget = sharesTarget(record, preview.scope)
    const releasedIds = record.params.tabIds
    const releasedTarget = !Array.isArray(releasedIds) || preview.scope.tabId === undefined || releasedIds.includes(preview.scope.tabId)
    if (record.method === 'Relay.taskReleased' && sameTask && releasedTarget) {
      void this.release(preview, 'task_released')
    } else if (record.method === 'Relay.taskPaused' && sameTask && (!scoped || sameTarget)) {
      void this.release(preview, 'task_paused')
    } else if (sameTarget && closedTarget) {
      void this.release(preview, 'target_closed')
    } else if (sameTarget && restrictedPage && (record.method === 'Extension.tabUpdated' || record.method === 'Page.frameNavigated')) {
      void this.release(preview, 'page_restricted')
    } else if (record.method === 'Page.screencastFrame' && https && previewId === preview.id) {
      this.writeFrame(preview, record, eventId)
    }
  }

  writeFrame(preview, record, eventId) {
    if (!preview.active || !preview.response || !matchesScope(preview.scope, record)) return
    if (eventId && preview.frameIds.has(eventId)) return
    const now = performance.now()
    if (now - preview.lastFrameAt < 1000 / preview.settings.maxFps) return
    const { data, metadata, sessionId: frameSessionId } = record.params
    if (typeof data !== 'string' || !data.length || data.length > MAX_FRAME_DATA || !Number.isSafeInteger(frameSessionId)) return
    if (data.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) return
    if (eventId) {
      preview.frameIds.add(eventId)
      if (preview.frameIds.size > MAX_FRAME_IDS) preview.frameIds.delete(preview.frameIds.values().next().value)
    }
    preview.lastFrameAt = now
    const frame = {
      type: 'frame', previewId: preview.id, receivedAt: Date.now(),
      data, metadata: frameMetadata(metadata), sessionId: frameSessionId,
    }
    if (!writeRecord(preview.response, frame)) void this.release(preview, 'client_closed')
  }

  disconnect(connection) {
    const preview = this.byConnection.get(connection)
    if (preview) void this.release(preview, 'extension_disconnected')
  }

  count(connection) {
    return this.byConnection.has(connection) ? 1 : 0
  }
}
