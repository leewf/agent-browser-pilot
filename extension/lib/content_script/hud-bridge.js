/**
 * Control HUD bridge — Service Worker side controller.
 *
 * Manages:
 *   - On-demand injection of `control-hud-ui.js` into controlled tabs only
 *   - Long-lived `pilot-hud` port registry (0ms fire-and-forget state/cursor pushes)
 *   - Per-tab pause/takeover/resume gate (`HudPauseController`)
 *   - Human-readable Chinese action descriptions (`describeCdpAction`)
 */

const HUD_PORT_NAME = 'pilot-hud'
const HUD_SCRIPT_FILE = 'lib/content_script/control-hud-ui.js'
const AUTH_CARD_PORT_NAME = 'pilot-auth-card'
const AUTH_CARD_SCRIPT_FILE = 'lib/content_script/auth-card-ui.js'
const INJECTABLE_URL_RE = /^(https?|file):\/\//i

/**
 * Extract a concise hostname or fallback title for in-page auth/takeover cards.
 * Pure helper (directly unit-testable in Node).
 */
export function formatAuthHost(url, title = '') {
  if (typeof url === 'string' && url) {
    try {
      const host = new URL(url).hostname
      if (host) return host
    } catch { /* fallback below */ }
  }
  return String(title || '').trim()
}

/**
 * Pure per-tab pause/resume gate (directly unit-testable in Node).
 */
export class HudPauseController {
  /** @type {Set<number>} */
  #paused = new Set()
  /** @type {Map<number, Set<(err?: Error) => void>>} */
  #waiters = new Map()

  isPaused(tabId) {
    return this.#paused.has(tabId)
  }

  pause(tabId) {
    this.#paused.add(tabId)
  }

  resume(tabId) {
    this.#paused.delete(tabId)
    const set = this.#waiters.get(tabId)
    if (!set) return
    this.#waiters.delete(tabId)
    for (const notify of set) notify()
  }

  cancel(tabId, reason = 'Tab revoked or closed while paused') {
    this.#paused.delete(tabId)
    const set = this.#waiters.get(tabId)
    if (!set) return
    this.#waiters.delete(tabId)
    const err = new Error(`TAB_PAUSED_CANCELLED: ${reason}`)
    for (const notify of set) notify(err)
  }

  clearAll() {
    for (const tabId of [...this.#paused, ...this.#waiters.keys()]) {
      this.cancel(tabId, 'Relay shutting down')
    }
  }

  async waitIfPaused(tabId, timeoutMs = 60000) {
    if (!this.#paused.has(tabId)) return false
    return new Promise((resolve, reject) => {
      let set = this.#waiters.get(tabId)
      if (!set) {
        set = new Set()
        this.#waiters.set(tabId, set)
      }
      const timer = setTimeout(() => {
        set.delete(notify)
        if (set.size === 0) this.#waiters.delete(tabId)
        reject(new Error(`Tab ${tabId} is paused by user (timed out after ${timeoutMs}ms)`))
      }, timeoutMs)

      const notify = (err) => {
        clearTimeout(timer)
        set.delete(notify)
        if (set.size === 0) this.#waiters.delete(tabId)
        if (err) reject(err)
        else resolve(true)
      }
      set.add(notify)
    })
  }
}

/**
 * Format a concise business-friendly Chinese HUD label for a browser action.
 * Pure helper (directly unit-testable in Node). Never leaks technical terms or selectors.
 */
export function describeCdpAction(method, params) {
  const m = String(method || '').trim()
  switch (m) {
    case 'Extension.click':
      return '正在点击页面'
    case 'Extension.input':
    case 'Input.insertText':
      return '正在输入内容'
    case 'Extension.pressKey':
    case 'Input.dispatchKeyEvent':
      return '正在按键操作'
    case 'Extension.scroll': {
      const dirMap = { up: '正在向上浏览', down: '正在向下浏览', left: '正在向左浏览', right: '正在向右浏览' }
      return dirMap[String(params?.direction || 'down').toLowerCase()] || '正在浏览页面'
    }
    case 'Extension.moveMouse':
      return '正在定位目标'
    case 'Extension.snapshot':
    case 'Extension.axSnapshot':
      return '正在查看页面内容'
    case 'Extension.snapshotDiff':
      return '正在检查页面变化'
    case 'Extension.actAndObserve':
      return '正在操作并确认结果'
    case 'Extension.batch':
      return '正在连续处理操作'
    case 'Extension.waitFor':
      return '正在等待页面就绪'
    case 'Extension.captureRegion':
      return '正在查看局部画面'
    case 'Extension.startScreencast':
      return '正在同步页面画面'
    case 'Extension.stopScreencast':
      return '已停止画面同步'
    case 'Extension.markElements':
      return '正在识别页面按钮'
    case 'Extension.getFrames':
      return '正在查看页面区域'
    case 'Extension.extractContent':
      return '正在读取页面信息'
    case 'Extension.findKeyword':
      return '正在查找页面内容'
    case 'Extension.getViewportInfo':
    case 'Extension.ensureZoom':
      return '正在适配页面视图'
    case 'Extension.waitForSelector':
      return '正在等待内容加载'
    case 'Extension.waitForNetworkIdle':
      return '正在等待页面加载'
    case 'Extension.uploadFile':
      return '正在上传文件'
    case 'Extension.captureViewport':
    case 'Extension.captureHighlightedViewport':
    case 'Page.captureScreenshot':
      return '正在查看页面画面'
    case 'Page.navigate': {
      try {
        const host = params?.url ? new URL(String(params.url)).hostname : ''
        return host ? `正在打开 ${host}` : '正在打开页面'
      } catch {
        return '正在打开页面'
      }
    }
    case 'Page.reload':
      return '正在刷新页面'
    case 'Input.dispatchMouseEvent':
      if (params?.type === 'mousePressed') return '正在点击页面'
      if (params?.type === 'mouseMoved') return '正在移动指针'
      return '正在操作页面'
    case 'Runtime.evaluate':
      return '正在处理页面信息'
    default:
      return '正在处理页面'
  }
}

/**
 * Build a business-friendly Chinese connection status notice for the top-right card.
 * Pure helper (directly unit-testable in Node). Never leaks technical terms or English status codes.
 */
export function formatConnectionNotice(kind) {
  switch (kind) {
    case 'exhausted':
      return {
        kind: 'exhausted',
        title: 'AI 控制连接已暂停',
        message: '本机服务暂未响应，已停止自动重试。确认服务就绪后可一键重新连接。',
        actionLabel: '重新连接',
        action: 'reconnect',
        dismissLabel: '暂不连接',
        tone: 'warning',
        autoHideMs: 0,
      }
    case 'connect_failed':
      return {
        kind: 'connect_failed',
        title: '暂未连接到本机服务',
        message: '正在后台尝试自动连接，请确认已启动 Agent Browser Pilot 服务。',
        actionLabel: '立即重试',
        action: 'reconnect',
        dismissLabel: '知道了',
        tone: 'warning',
        autoHideMs: 8000,
      }
    case 'reconnecting':
    default:
      return {
        kind: 'reconnecting',
        title: 'AI 控制连接已暂时断开',
        message: '正在自动恢复与本机服务的连接，无需手动操作。',
        actionLabel: '立即重连',
        action: 'reconnect',
        dismissLabel: '知道了',
        tone: 'warning',
        autoHideMs: 8000,
      }
  }
}

const _pauseCtrl = new HudPauseController()
/** @type {Map<number, chrome.runtime.Port>} */
const _ports = new Map()
/** @type {Map<number, Promise<void>>} */
const _injecting = new Map()
/** @type {Map<number, chrome.runtime.Port>} tabId -> auth-card port */
const _authPorts = new Map()
/** @type {{ targetTabId: number, hostname: string, title: string } | null} */
let _pendingAuthCard = null
/** @type {ReturnType<typeof formatConnectionNotice> | null} */
let _pendingNoticeCard = null

function hasScriptingApi() {
  return typeof chrome !== 'undefined' && Boolean(chrome?.scripting?.executeScript && chrome?.tabs?.get)
}

function postToHud(tabId, msg) {
  const port = _ports.get(tabId)
  if (!port) return false
  try {
    port.postMessage(msg)
    return true
  } catch {
    _ports.delete(tabId)
    return false
  }
}

export function isTabPaused(tabId) {
  return _pauseCtrl.isPaused(tabId)
}

export function pauseTab(tabId) {
  if (!tabId) return
  _pauseCtrl.pause(tabId)
  postToHud(tabId, {
    type: 'hud:state',
    mode: 'paused',
    action: '已暂停 · 你正在接管',
    meta: '',
    showTakeoverCard: true,
  })
}

export function resumeTab(tabId) {
  if (!tabId) return
  _pauseCtrl.resume(tabId)
  postToHud(tabId, { type: 'hud:state', mode: 'active', action: '已恢复控制', meta: '' })
}

export function waitIfPaused(tabId, timeoutMs) {
  return _pauseCtrl.waitIfPaused(tabId, timeoutMs)
}

export async function ensureHudInjected(tabId) {
  if (!tabId || _ports.has(tabId) || !hasScriptingApi()) return
  const existing = _injecting.get(tabId)
  if (existing) return existing

  const task = (async () => {
    try {
      const tab = await chrome.tabs.get(tabId).catch(() => null)
      if (!tab?.url || !INJECTABLE_URL_RE.test(tab.url)) return
      await chrome.scripting.executeScript({
        target: { tabId },
        files: [HUD_SCRIPT_FILE],
      })
    } catch { /* tab restricted or closed */ }
  })().finally(() => {
    _injecting.delete(tabId)
  })
  _injecting.set(tabId, task)
  return task
}

export function removeHud(tabId) {
  if (!tabId) return
  _pauseCtrl.cancel(tabId)
  const port = _ports.get(tabId)
  if (port) {
    try { port.postMessage({ type: 'hud:destroy' }) } catch { /* noop */ }
    try { port.disconnect() } catch { /* noop */ }
    _ports.delete(tabId)
  }
}

export function cleanupAllHuds() {
  _pauseCtrl.clearAll()
  for (const tabId of [..._ports.keys()]) removeHud(tabId)
}

export function pushHudAction(tabId, action, meta = '') {
  if (!tabId || _pauseCtrl.isPaused(tabId)) return
  postToHud(tabId, { type: 'hud:state', mode: 'active', action, meta })
}

export function pushHudDone(tabId, action, elapsedMs) {
  if (!tabId || _pauseCtrl.isPaused(tabId)) return
  const meta = typeof elapsedMs === 'number' ? `${Math.round(elapsedMs)}ms` : ''
  postToHud(tabId, { type: 'hud:state', mode: 'standby', action: action || '已完成', meta })
}

export function pushHudCursor(tabId, x, y, opts = {}) {
  if (!tabId || typeof x !== 'number' || typeof y !== 'number') return
  postToHud(tabId, {
    type: 'hud:cursor',
    x,
    y,
    click: opts.click === true,
    action: opts.action || '',
  })
}

export function registerHudListener({ onPause, onResume, onRevoke } = {}) {
  if (typeof chrome === 'undefined' || !chrome?.runtime?.onConnect?.addListener) return
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== HUD_PORT_NAME) return
    const tabId = port.sender?.tab?.id
    if (!tabId) return

    _ports.set(tabId, port)
    if (_pauseCtrl.isPaused(tabId)) {
      postToHud(tabId, {
        type: 'hud:state',
        mode: 'paused',
        action: '已暂停 · 你正在接管',
        meta: '',
        showTakeoverCard: true,
      })
    } else {
      postToHud(tabId, {
        type: 'hud:state',
        mode: 'standby',
        action: 'AI 控制中',
        meta: '',
      })
    }

    port.onMessage.addListener((msg) => {
      if (!msg?.type) return
      if (msg.type === 'hudPause') {
        if (typeof onPause === 'function') onPause(tabId)
        else pauseTab(tabId)
      } else if (msg.type === 'hudResume') {
        if (typeof onResume === 'function') onResume(tabId)
        else resumeTab(tabId)
      } else if (msg.type === 'hudRevoke') {
        removeHud(tabId)
        onRevoke?.(tabId)
      }
    })

    port.onDisconnect.addListener(() => {
      if (_ports.get(tabId) === port) _ports.delete(tabId)
    })
  })
}

// ── Top-right in-page authorization card (Muse-style) ──

function postAuthCard(port, msg) {
  try {
    port.postMessage(msg)
    return true
  } catch {
    return false
  }
}

export function dismissAuthCard(targetTabId) {
  if (targetTabId == null || _pendingAuthCard?.targetTabId === targetTabId) {
    _pendingAuthCard = null
  }
  for (const [id, port] of [..._authPorts.entries()]) {
    const ok = postAuthCard(port, { type: 'authCard:dismiss', targetTabId })
    if (!ok) _authPorts.delete(id)
  }
}

export async function showAuthCard(targetTabId, { title = '', url = '', displayTabIds = [] } = {}) {
  if (!hasScriptingApi() || typeof targetTabId !== 'number') return false
  const hostname = formatAuthHost(url, title)
  _pendingAuthCard = { targetTabId, hostname, title }
  const payload = { type: 'authCard:show', targetTabId, hostname, title }
  const candidates = [...new Set([targetTabId, ...displayTabIds].filter((id) => typeof id === 'number' && id > 0))]

  let displayed = 0
  await Promise.allSettled(candidates.map(async (tabId) => {
    const existingPort = _authPorts.get(tabId)
    if (existingPort && postAuthCard(existingPort, payload)) {
      displayed++
      return
    }
    try {
      const tab = await chrome.tabs.get(tabId).catch(() => null)
      if (!tab?.url || !INJECTABLE_URL_RE.test(tab.url)) return
      await chrome.scripting.executeScript({
        target: { tabId },
        files: [AUTH_CARD_SCRIPT_FILE],
      })
      displayed++
    } catch { /* tab restricted or closed */ }
  }))

  return displayed > 0
}

export function dismissStatusNotice() {
  _pendingNoticeCard = null
  for (const [id, port] of [..._authPorts.entries()]) {
    const ok = postAuthCard(port, { type: 'noticeCard:dismiss' })
    if (!ok) _authPorts.delete(id)
  }
}

export async function showStatusNotice(kind) {
  if (_pendingAuthCard) return false
  if (!hasScriptingApi()) return false
  const notice = formatConnectionNotice(kind)
  _pendingNoticeCard = notice
  const payload = { type: 'noticeCard:show', ...notice }

  let activeTabs = []
  try {
    activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => [])
  } catch { /* ignore */ }
  const tab = (activeTabs || []).find((t) => typeof t?.id === 'number' && t?.url && INJECTABLE_URL_RE.test(t.url))
  if (!tab) return false

  const existingPort = _authPorts.get(tab.id)
  if (existingPort && postAuthCard(existingPort, payload)) {
    return true
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: [AUTH_CARD_SCRIPT_FILE],
    })
    return true
  } catch {
    return false
  }
}

export function registerAuthCardListener({ onDecision, onNoticeAction } = {}) {
  if (typeof chrome === 'undefined' || !chrome?.runtime?.onConnect?.addListener) return
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== AUTH_CARD_PORT_NAME) return
    const tabId = port.sender?.tab?.id
    if (!tabId) return

    _authPorts.set(tabId, port)
    if (_pendingAuthCard) {
      postAuthCard(port, { type: 'authCard:show', ..._pendingAuthCard })
    } else if (_pendingNoticeCard) {
      postAuthCard(port, { type: 'noticeCard:show', ..._pendingNoticeCard })
    }

    port.onMessage.addListener((msg) => {
      if (msg?.type === 'authCard:decision') {
        const targetTabId = Number(msg.targetTabId)
        if (!Number.isInteger(targetTabId)) return
        const allowed = msg.allowed === true
        dismissAuthCard(targetTabId)
        onDecision?.(targetTabId, allowed)
      } else if (msg?.type === 'noticeCard:action') {
        const action = typeof msg.action === 'string' ? msg.action : ''
        dismissStatusNotice()
        onNoticeAction?.(action)
      } else if (msg?.type === 'noticeCard:dismissed') {
        dismissStatusNotice()
      }
    })

    port.onDisconnect.addListener(() => {
      if (_authPorts.get(tabId) === port) _authPorts.delete(tabId)
    })
  })
}
