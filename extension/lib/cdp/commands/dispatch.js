/**
 * CDP command dispatch — main routing logic.
 *
 * Routes incoming forwardCDPCommand messages to the appropriate handler:
 *   Target.*     → target-ops.js   (tab creation, closing, activation)
 *   Extension.*  → content_script/extension-ops.js (viewport, content, elements, actions)
 *   Other CDP    → chrome.debugger.sendCommand (transparent forwarding)
 *
 * @param {import('../tabs/manager.js').TabManager} mgr
 * @returns {(msg: any) => Promise<any>}
 */

import { createTargetOps } from './target-ops.js'
import { createPageTools } from '../../content_script/page-tools.js'
import {
  extGetViewportInfo, extEnsureZoom, extCaptureViewport,
  extExtractContent, extMarkElements, extClick, extInput, extUploadFile,
} from '../../content_script/extension-ops.js'
import { extPressKey } from '../../content_script/press-key.js'
import { extScroll } from '../../content_script/scroll.js'
import { extFindKeyword } from '../../content_script/find-keyword.js'
import { extMoveMouse } from '../../content_script/move-mouse.js'
import { extWaitForSelector } from '../../content_script/wait-for-selector.js'
import { extSnapshot as extAxSnapshot, extGetFrames } from '../../content_script/cdp-snapshot.js'
import { extWaitForNetworkIdle } from '../../content_script/network-idle.js'
import {
  describeCdpAction,
  ensureHudInjected,
  pushHudAction,
  pushHudCursor,
  pushHudDone,
  waitIfPaused,
} from '../../content_script/hud-bridge.js'
import { renderHighlightedScreenshot } from '../../content_script/highlight-screenshot.js'
import { createLogger } from '../../logger.js'
import { RUNTIME_ENABLE_DELAY, CDP_COMMAND_TIMEOUT, withTimeout } from './utils.js'

const log = createLogger('dispatch')

const MAX_QUEUE_DEPTH = 100
const _tabQueues = new Map()

function getTabQueue(tabId) {
  if (!tabId) return null
  let q = _tabQueues.get(tabId)
  if (!q) {
    q = { running: false, queue: [] }
    _tabQueues.set(tabId, q)
  }
  return q
}

async function processQueue(q) {
  if (q.running) return
  q.running = true
  try {
    while (q.queue.length > 0) {
      const { task, resolve, reject } = q.queue.shift()
      try {
        resolve(await task())
      } catch (err) {
        reject(err)
      }
    }
  } finally {
    q.running = false
  }
}

function enqueueForTab(tabId, task) {
  const q = getTabQueue(tabId)
  if (!q) return task()
  if (q.queue.length >= MAX_QUEUE_DEPTH) {
    return Promise.reject(new Error(`Tab ${tabId} command queue full (${MAX_QUEUE_DEPTH})`))
  }
  return new Promise((resolve, reject) => {
    q.queue.push({ task, resolve, reject })
    void processQueue(q).finally(() => {
      if (!q.running && q.queue.length === 0 && _tabQueues.get(tabId) === q) _tabQueues.delete(tabId)
    })
  })
}

export function cleanupTabQueue(tabId) {
  _tabQueues.delete(tabId)
}

export function cleanupAllTabQueues() {
  _tabQueues.clear()
}

const TASK_METHODS = new Set([
  'Extension.getViewportInfo', 'Extension.ensureZoom', 'Extension.captureViewport',
  'Extension.extractContent', 'Extension.markElements', 'Extension.click', 'Extension.input',
  'Extension.pressKey', 'Extension.scroll', 'Extension.findKeyword', 'Extension.moveMouse',
  'Extension.captureHighlightedViewport', 'Extension.snapshot', 'Extension.snapshotDiff',
  'Extension.waitFor', 'Extension.captureRegion', 'Extension.batch', 'Extension.actAndObserve',
  'Extension.axSnapshot', 'Extension.getFrames', 'Extension.uploadFile',
  'Extension.waitForSelector', 'Extension.waitForNetworkIdle',
  'Extension.startScreencast', 'Extension.stopScreencast', 'Page.navigate', 'Page.reload',
])

export function createDispatcher(mgr, tasks, { signalForTab, screencast, onRelease, onCommand } = {}) {
  const { cdpCreateTarget, cdpCloseTarget, cdpCloseAllAgentTabs, cdpActivateTarget } = createTargetOps(mgr, tasks)
  const pageTools = createPageTools({ dispatchAction: (method, tabId, params) => runOnTab(method, tabId, params, {}, undefined) })

  async function cdpRuntimeEnable(debuggee, params) {
    try {
      await chrome.debugger.sendCommand(debuggee, 'Runtime.disable')
      await new Promise((r) => setTimeout(r, RUNTIME_ENABLE_DELAY))
    } catch (err) {
      log.debug('Runtime.disable pre-step failed:', err)
    }
    return withTimeout(
      chrome.debugger.sendCommand(debuggee, 'Runtime.enable', params),
      CDP_COMMAND_TIMEOUT,
      'Runtime.enable',
    )
  }

  async function runOnTab(method, tabId, params, context, sessionId, signal) {
      if (!tabId) throw new Error(`No attached tab for method ${method}`)
      const guard = async () => {
        signal?.throwIfAborted()
        if (!tasks || (!context.taskId && !tasks.ownerOf(tabId))) return
        const tab = await chrome.tabs.get(tabId)
        signal?.throwIfAborted()
        const effectiveUrl = (tab.url && tab.url !== 'about:blank') ? tab.url : (tab.pendingUrl || tab.url)
        const access = { ...context, tabId, url: effectiveUrl, navigateUrl: method === 'Page.navigate' ? params?.url : undefined }
        tasks.assertAccess(access)
        if (tab.pendingUrl && tab.pendingUrl !== effectiveUrl) tasks.assertAccess({ ...access, url: tab.pendingUrl })
        if (!TASK_METHODS.has(method) && !['Target.closeTarget', 'Target.activateTarget'].includes(method)) {
          throw new Error(`TASK_METHOD_UNAVAILABLE: ${method}`)
        }
      }
      if (method === 'Extension.stopScreencast' && screencast) {
        return screencast.stopLease(tabId, params?.previewId, context.taskId)
      }
      await guard()
      mgr.onCdpCommand?.(tabId)
      onCommand?.(context.taskId, describeCdpAction(method, params))

      if (method === 'Target.closeTarget') return cdpCloseTarget(params, tabId, context)
      if (method === 'Target.activateTarget') return cdpActivateTarget(params, tabId, context)
      if (method === 'Extension.startScreencast') {
        if (!context.taskId || !screencast) throw new Error('PREVIEW_TASK_REQUIRED')
        if (!await mgr.ensureAttached(tabId)) throw new Error('DEBUGGER_UNAVAILABLE')
        await guard()
        return screencast.start(tabId, params, context, sessionId)
      }

      if (['Extension.snapshot', 'Extension.snapshotDiff', 'Extension.waitFor', 'Extension.captureRegion', 'Extension.batch', 'Extension.actAndObserve'].includes(method)) {
        if (!await mgr.ensureAttached(tabId)) throw new Error('DEBUGGER_UNAVAILABLE')
        await guard()
        const skipToolHud = method === 'Extension.captureRegion'
        const toolLabel = describeCdpAction(method, params)
        const toolStart = performance.now()
        if (mgr.isControlled(tabId)) void ensureHudInjected(tabId)
        if (!skipToolHud) pushHudAction(tabId, toolLabel)
        const signals = [signal, signalForTab?.(tabId)].filter(Boolean)
        const pageSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
        try {
          return await pageTools.handle(method, tabId, params, {
            signal: pageSignal,
            dispatchAction: (action, options, state) => runOnTab(action, tabId, options, context, sessionId, state?.signal || pageSignal),
          })
        } finally {
          if (!skipToolHud) pushHudDone(tabId, toolLabel, performance.now() - toolStart)
        }
      }

      // ── Extension.* 权限管理（不要求已受控，避免阻断授权流程）──
      if (method === 'Extension.requestTabPermission') {
        return mgr.requestAuthNotification(tabId)
      }
      if (method === 'Extension.getTabPermission') {
        return mgr.getTabPermission(tabId)
      }
      if (method === 'Extension.allowTab') {
        throw new Error('USER_APPROVAL_REQUIRED: 请从 Chrome 扩展界面批准标签')
      }
      if (method === 'Extension.revokeTab') {
        mgr.revokeTab(tabId)
        return mgr.getTabPermission(tabId)
      }

      // ── Extension.* 页面读写与标准 CDP：受控门禁 + 暂停接管闸门 + HUD 实时进度推送 ──
      const skipHudFlash =
        method === 'Page.captureScreenshot' ||
        method === 'Extension.captureViewport' ||
        method === 'Extension.captureHighlightedViewport' ||
        method === 'Extension.captureRegion'
      const actionLabel = describeCdpAction(method, params)
      const tStart = performance.now()
      const waitTimeoutMs = Math.max(CDP_COMMAND_TIMEOUT + 5000, Math.min(125000, (Number(params?.timeoutMs) || 0) + 10000))

      if (!await mgr.ensureAttached(tabId)) throw new Error('DEBUGGER_UNAVAILABLE')
      if (!context.taskId && !tasks?.ownerOf(tabId)) {
        await waitIfPaused(tabId, waitTimeoutMs)
      }
      await guard()
      if (mgr.isControlled(tabId)) void ensureHudInjected(tabId)
      if (!skipHudFlash) pushHudAction(tabId, actionLabel)
      if (method === 'Input.dispatchMouseEvent' && typeof params?.x === 'number' && typeof params?.y === 'number') {
        pushHudCursor(tabId, params.x, params.y, { click: params.type === 'mousePressed' })
      }

      try {
        if (method === 'Extension.getViewportInfo') return await extGetViewportInfo(tabId)
        if (method === 'Extension.ensureZoom') return await extEnsureZoom(tabId, params)
        if (method === 'Extension.captureViewport') return await extCaptureViewport(tabId, params)
        if (method === 'Extension.extractContent') return await extExtractContent(tabId)
        if (method === 'Extension.markElements') return await extMarkElements(tabId, params)
        if (method === 'Extension.click') return await extClick(tabId, params)
        if (method === 'Extension.input') return await extInput(tabId, params)
        if (method === 'Extension.pressKey') return await extPressKey(tabId, params)
        if (method === 'Extension.scroll') return await extScroll(tabId, params)
        if (method === 'Extension.findKeyword') return await extFindKeyword(tabId, params)
        if (method === 'Extension.moveMouse') return await extMoveMouse(tabId, params)
        if (method === 'Extension.waitForSelector') return await extWaitForSelector(tabId, params)
        if (method === 'Extension.axSnapshot') return await extAxSnapshot(tabId, params)
        if (method === 'Extension.getFrames') return await extGetFrames(tabId)
        if (method === 'Extension.uploadFile') return await extUploadFile(tabId, params)
        if (method === 'Extension.waitForNetworkIdle') return await extWaitForNetworkIdle(tabId, params)
        if (method === 'Extension.captureHighlightedViewport') {
          const marked = await extMarkElements(tabId, params)
          const shot = await extCaptureViewport(tabId, params)
          const annotated = await renderHighlightedScreenshot(
            shot.data, marked.elements, shot.width, shot.height,
          )
          return { data: annotated, width: shot.width, height: shot.height, dpr: shot.dpr, elements: marked.elements }
        }

        // ── Standard CDP forwarding (requires debugger attach) ──
        /** @type {chrome.debugger.DebuggerSession} */
        const debuggee = { tabId }

        if (method === 'Runtime.enable') return await cdpRuntimeEnable(debuggee, params)

        const tabState = mgr.get(tabId)
        const mainSessionId = tabState?.sessionId
        const debuggerSession =
          sessionId && mainSessionId && sessionId !== mainSessionId
            ? { ...debuggee, sessionId }
            : debuggee

        return await withTimeout(
          chrome.debugger.sendCommand(debuggerSession, method, params),
          CDP_COMMAND_TIMEOUT,
          method,
        )
      } finally {
        if (!skipHudFlash) pushHudDone(tabId, actionLabel, performance.now() - tStart)
      }
  }

  return async function handleForwardCdpCommand(msg, signal) {
    await tasks?.ready
    signal?.throwIfAborted()
    const envelope = msg?.params || {}
    const method = String(envelope.method || '').trim()
    const params = envelope.params || {}
    const sessionId = typeof envelope.sessionId === 'string' ? envelope.sessionId : undefined
    if ((envelope.taskId && params.taskId && envelope.taskId !== params.taskId) ||
        (envelope.epoch != null && params.epoch != null && envelope.epoch !== params.epoch)) {
      throw new Error('TASK_CONTEXT_MISMATCH')
    }
    const context = { taskId: envelope.taskId ?? params.taskId, epoch: envelope.epoch ?? params.epoch, epochs: params.epochs, signal }
    const targetId = typeof params.targetId === 'string' ? params.targetId : undefined
    const matches = []
    if (sessionId) matches.push(mgr.getBySessionId(sessionId)?.tabId)
    if (targetId) matches.push(mgr.getByTargetId(targetId))
    if (Number.isInteger(params.tabId)) matches.push(params.tabId)
    if (matches.some(id => !id || id !== matches[0])) throw new Error('TARGET_MISMATCH_OR_UNAVAILABLE')
    const explicitTabId = matches[0]
    const tabId = explicitTabId ?? (!context.taskId && !method.startsWith('Task.') ? mgr.resolveTabId() : null)

    if (method === 'Extension.listTabs' || method === 'Extension.getTabList' || method === 'Target.getTargets') {
      await mgr.loadPermissions()
      if (mgr.size === 0) await mgr.discoverAll(() => true)
      const tabs = []
      for (const [id, tab] of mgr.entries()) {
        if (method === 'Extension.listTabs') {
          if (!mgr.isControlled(id) || (tasks.ownerOf(id) || null) !== (context.taskId || null)) continue
          tabs.push({ tabId: id, sessionId: tab.sessionId, targetId: tab.targetId, url: tab.url, title: tab.title, allowed: mgr.isAllowed(id), controlled: mgr.isControlled(id), ...tasks.getTab(id) })
        } else {
          tabs.push({
            tabId: id, sessionId: tab.sessionId, targetId: tab.targetId, type: 'page',
            url: tab.url || '', title: tab.title || '', attached: tab.state === 'connected',
            state: tab.state, allowed: mgr.isAllowed(id), controlled: mgr.isControlled(id),
            isAgent: mgr.isAgent(id), ...tasks.getTab(id),
          })
        }
      }
      return method === 'Target.getTargets' ? { targetInfos: tabs, tabs } : { tabs }
    }
    if (method === 'Task.register') {
      const registered = tasks.register({ taskId: context.taskId, title: params.title })
      await tasks.flush()
      return registered
    }
    if (method === 'Task.list') return tasks.list()
    if (method === 'Task.bind') {
      if (!tabId || !mgr.isControlled(tabId)) throw new Error('TAB_PERMISSION_REQUIRED')
      const tab = await chrome.tabs.get(tabId)
      signal?.throwIfAborted()
      if (tab.pendingUrl && tab.pendingUrl !== tab.url) throw new Error('TAB_NAVIGATION_PENDING')
      const bound = tasks.bind({ ...context, tabId, url: tab.url })
      await tasks.flush()
      return bound
    }
    if (method === 'Task.release') {
      const members = tasks.list().find(item => item.taskId === context.taskId)?.tabIds || []
      for (const id of members) {
        if (!tabId || tabId === id) tasks.assertAccess({ ...context, tabId: id, epoch: context.epochs?.[id] ?? context.epoch })
      }
      const released = tasks.release({ taskId: context.taskId, tabId: tabId || undefined })
      await Promise.all([tasks.flush(), onRelease?.(released)])
      return released
    }
    if (method === 'Target.createTarget') return cdpCreateTarget(params, context)
    if (method === 'Target.closeAllAgentTabs') return cdpCloseAllAgentTabs(context)
    return enqueueForTab(tabId, () => runOnTab(method, tabId, params, context, sessionId, signal))
  }
}
