/**
 * TabManager — Lazy Attach architecture.
 *
 * Encapsulates all tab state: discovery, lazy physical attach, agent tracking.
 *
 * Tab lifecycle:
 *   virtual   → discovered by chrome.tabs.query, no chrome.debugger session
 *   attaching → chrome.debugger.attach() in flight
 *   connected → physically attached via chrome.debugger
 *
 * Relay notifications:
 *   Extension.tabDiscovered        — virtual tab discovered (relay stores, Playwright ignores)
 *   Extension.tabUpdated           — virtual tab metadata (title/url) changed
 *   Extension.tabRemoved           — virtual tab removed from cache
 *   Target.attachedToTarget        — physical debugger attached (Playwright sees this)
 *   Target.detachedFromTarget      — physical debugger detached (Playwright sees this)
 *
 * Delegates to:
 *   SessionIndicators  — spinner animation + idle tab detection
 *   AgentGroupManager  — Chrome tab group management
 */

import { TabType } from '../../constants.js'
import { createLogger } from '../../logger.js'
import { attachDebugger, detachDebugger, detachAll } from './debugger-attach.js'
import { SessionIndicators } from './session-indicators.js'
import { AgentGroupManager } from './agent-group.js'
import { startKeepAlive, stopKeepAlive } from '../../content_script/keepalive.js'
import {
  ensureHudInjected,
  removeHud,
  cleanupAllHuds,
  isTabPaused,
  showAuthCard,
  dismissAuthCard,
} from '../../content_script/hud-bridge.js'
import { clearTabRefs, clearAllRefs } from '../../content_script/cdp-snapshot.js'
import { cleanupNetworkTab, cleanupAllNetworkTabs } from '../../content_script/network-idle.js'
import { cleanupTabQueue, cleanupAllTabQueues } from '../commands/dispatch.js'
import { interceptEvent } from '../events/index.js'

const log = createLogger('tabs')

const CANCELLED_TABS_KEY = 'pilot_cancelledTabs'
const TAB_PERMISSIONS_KEY = 'pilot_allowedTabs'
const TAB_PERMISSIONS_LOCAL_KEY = 'pilot_allowedTabOrigins'

function getUrlOrigin(url) {
  if (!url) return ''
  try {
    const u = new URL(url)
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'file:') return u.origin
  } catch { /* ignore */ }
  return ''
}

/**
 * Filter saved permission entries against live Chrome tabs.
 * Accepts `{ tabId, origin }` records (local storage) or legacy numeric tabIds (session storage).
 */
export function filterMatchingTabPermissions(savedEntries, liveTabs) {
  const liveOriginById = new Map()
  for (const t of liveTabs || []) {
    if (typeof t?.id === 'number' && Number.isInteger(t.id)) {
      liveOriginById.set(t.id, getUrlOrigin(t.url))
    }
  }
  const matchedIds = []
  const validEntries = []
  const seen = new Set()

  for (const item of savedEntries || []) {
    if (typeof item === 'number' && Number.isInteger(item)) {
      if (!seen.has(item) && liveOriginById.has(item)) {
        seen.add(item)
        matchedIds.push(item)
        const origin = liveOriginById.get(item)
        if (origin) validEntries.push({ tabId: item, origin })
      }
      continue
    }
    const tabId = item?.tabId
    const savedOrigin = typeof item?.origin === 'string' ? item.origin : ''
    if (typeof tabId !== 'number' || !Number.isInteger(tabId) || seen.has(tabId)) continue
    if (!liveOriginById.has(tabId)) continue
    const liveOrigin = liveOriginById.get(tabId)
    if (savedOrigin && liveOrigin !== savedOrigin) continue
    seen.add(tabId)
    matchedIds.push(tabId)
    if (liveOrigin) validEntries.push({ tabId, origin: liveOrigin })
  }

  return { matchedIds, validEntries }
}

let _sessionSeq = 0

const DEBUGGABLE_URL_RE = /^(https?|file):\/\//

function isDebuggableUrl(url) {
  if (!url) return false
  return DEBUGGABLE_URL_RE.test(url) || url === 'about:blank'
}

export class TabManager {
  /** @type {Map<number, {state: string, sessionId: string, targetId: string, url?: string, title?: string}>} */
  #tabs = new Map()
  /** @type {Map<string, number>} sessionId → tabId */
  #bySession = new Map()
  /** @type {Map<string, number>} targetId → tabId */
  #byTarget = new Map()
  /** @type {Map<string, number>} child sessionId → parent tabId */
  #childSession = new Map()
  /** @type {Map<number, Set<string>>} parent tabId → child sessionIds */
  #childSets = new Map()
  /** @type {Map<number, string>} tabId → TabType */
  #agentTabs = new Map()
  /** @type {Set<number>} */
  #cancelled = new Set()
  /** @type {Set<number>} */
  #allowed = new Set()
  /** @type {Set<number>} */
  #pendingAuthTabs = new Set()
  /** @type {Map<number, number>} tabId → last operation timestamp */
  #lastOp = new Map()
  /** @type {Map<number, {resolve: Function, timer: number}>} tabId → auth request resolvers */
  #authRequests = new Map()
  /** @type {Map<number, Promise<boolean>>} tabId → pending attach promise */
  #pending = new Map()
  #retainedCount = 0
  /** @type {boolean} */
  #shuttingDown = false
  /** @type {number|null} */
  #lastAttached = null
  /** @type {(payload: any) => void} */
  #sendToRelay

  /** @type {SessionIndicators} */
  #indicators
  /** @type {AgentGroupManager} */
  #group

  /**
   * @param {(payload: any) => void} sendToRelay — fire-and-forget relay send function
   */
  constructor(sendToRelay) {
    this.#sendToRelay = sendToRelay
    this.#group = new AgentGroupManager()
    this.#indicators = new SessionIndicators({
      getGroupId: () => this.#group.groupId,
      getTabEntries: () => this.#tabs.entries(),
      detachTab: (tabId, reason) => void this.detach(tabId, reason),
    })
    this.#initAuthNotifications()
  }

  // ── CDP command tracking (forwarded from dispatch) ──

  onCdpCommand(tabId) {
    this.#indicators.trackCommand(tabId)
    this.touchTab(tabId)
  }

  // ── Session lifecycle ──

  startSessionIndicators() {
    this.#indicators.start()
  }

  stopSessionIndicators() {
    this.#indicators.stop()
  }

  handleIndicatorAlarm(alarmName) {
    return this.#indicators.handleAlarm(alarmName)
  }

  // ── Tab group ──

  async addToAgentGroup(tabId) {
    await this.#group.addTab(tabId)
  }

  async dissolveAgentGroup() {
    const agentIds = new Set(this.#agentTabs.keys())
    await this.#group.dissolve(agentIds)
  }

  /**
   * Atomic shutdown: optionally dissolve agent group, then clear all state.
   * Dissolution runs BEFORE clearAll() so that the groupId and agentTabs
   * are still available for deciding which tabs to close vs ungroup.
   */
  async shutdown({ dissolveGroup = false } = {}) {
    if (dissolveGroup) {
      await this.dissolveAgentGroup()
    }
    return this.clearAll()
  }

  // ── Tab state queries ──

  get size() { return this.#tabs.size }
  has(tabId) { return this.#tabs.has(tabId) }
  get(tabId) { return this.#tabs.get(tabId) }
  entries() { return this.#tabs.entries() }

  get agentTabCount() { return this.#agentTabs.size }
  get retainedTabCount() { return this.#retainedCount }
  get agentTabs() { return this.#agentTabs }

  // ── Lookup ──

  getBySessionId(sessionId) {
    const direct = this.#bySession.get(sessionId)
    if (direct !== undefined) return { tabId: direct, kind: 'main' }
    const child = this.#childSession.get(sessionId)
    if (child !== undefined) return { tabId: child, kind: 'child' }
    return null
  }

  getByTargetId(targetId) {
    return this.#byTarget.get(targetId) ?? null
  }

  resolveTabId(sessionId, targetId) {
    if (sessionId) {
      const found = this.getBySessionId(sessionId)
      if (found) return found.tabId
    }
    if (targetId) {
      const found = this.getByTargetId(targetId)
      if (found !== null) return found
    }
    if (this.#lastAttached !== null && this.#tabs.has(this.#lastAttached)) {
      return this.#lastAttached
    }
    return null
  }

  // ── User-cancelled tab tracking (persisted to session storage) ──

  markCancelled(tabId) {
    this.#cancelled.add(tabId)
    void this.#persistCancelled()
  }

  isCancelled(tabId) { return this.#cancelled.has(tabId) }

  removeCancelled(tabId) {
    this.#cancelled.delete(tabId)
    void this.#persistCancelled()
  }

  async loadCancelled() {
    try {
      const { [CANCELLED_TABS_KEY]: ids } = await chrome.storage.session.get(CANCELLED_TABS_KEY)
      const arr = Array.isArray(ids) ? ids : []
      this.#cancelled.clear()
      for (const id of arr) {
        if (typeof id === 'number' && Number.isInteger(id)) this.#cancelled.add(id)
      }
    } catch (err) {
      log.warn('loadCancelled failed:', err)
    }
  }

  async #persistCancelled() {
    try {
      await chrome.storage.session.set({ [CANCELLED_TABS_KEY]: [...this.#cancelled] })
    } catch (err) {
      log.warn('persistCancelled failed:', err)
    }
  }

  // ── User permission tracking (allowed tabs) ──

  isAllowed(tabId) { return this.#allowed.has(tabId) }

  allowTab(tabId, persist = true) {
    this.#pendingAuthTabs.delete(tabId)
    dismissAuthCard(tabId)
    const already = this.#allowed.has(tabId)
    if (!already) {
      this.#allowed.add(tabId)
      this.touchTab(tabId)
      this.#resolveAuthRequest(tabId, true)
      void startKeepAlive(tabId)
      void this.addToAgentGroup(tabId)
      if (persist) void this.#persistAllowed()
    }
    // 按需注入可视化操控 HUD（仅限受控标签）
    void ensureHudInjected(tabId)
  }

  revokeTab(tabId, persist = true) {
    this.#pendingAuthTabs.delete(tabId)
    dismissAuthCard(tabId)
    if (!this.#allowed.has(tabId)) return
    this.#allowed.delete(tabId)
    this.#resolveAuthRequest(tabId, false)
    void stopKeepAlive(tabId)
    void this.#group.removeTab(tabId)
    if (!this.isAgent(tabId)) removeHud(tabId)
    if (persist) void this.#persistAllowed()
  }

  hasPendingAuth(tabId) {
    return this.#pendingAuthTabs.has(tabId)
  }

  isControlled(tabId) { return this.isAgent(tabId) || this.isAllowed(tabId) }

  countControlledTabs() {
    let count = 0
    for (const id of this.#agentTabs.keys()) count++
    for (const id of this.#allowed) {
      if (!this.#agentTabs.has(id)) count++
    }
    return count
  }

  controlledTabs() {
    const ids = new Set([...this.#agentTabs.keys(), ...this.#allowed])
    return [...ids].map((id) => ({ tabId: id, entry: this.#tabs.get(id) })).filter((x) => x.entry)
  }

  findOldestIdleControlledTab() {
    let oldestId = null
    let oldestTs = Infinity
    for (const { tabId } of this.controlledTabs()) {
      if (this.isRetained(tabId)) continue
      if (this.isCancelled(tabId)) continue
      const ts = this.#lastOp.get(tabId) || 0
      if (ts < oldestTs) {
        oldestTs = ts
        oldestId = tabId
      }
    }
    return oldestId
  }

  /**
   * @param {string} url
   * @param {{ allowedOnly?: boolean, controlledOnly?: boolean }} [opts]
   * @returns {number|null}
   */
  #findTabByHostnameBase(url, opts = {}) {
    const { allowedOnly = false, controlledOnly = false } = opts
    try {
      const target = new URL(url).hostname
      if (!target) return null
      let best = null
      let bestTs = 0
      for (const [tabId, entry] of this.#tabs) {
        if (allowedOnly && !this.isAllowed(tabId)) continue
        if (controlledOnly && !this.isControlled(tabId)) continue
        if (!entry?.url) continue
        try {
          const host = new URL(entry.url).hostname
          if (host === target) {
            const ts = this.#lastOp.get(tabId) || 0
            if (ts >= bestTs) {
              best = tabId
              bestTs = ts
            }
          }
        } catch { /* 忽略单个 URL 解析失败 */ }
      }
      return best
    } catch {
      return null
    }
  }

  findAllowedTabByHostname(url) {
    return this.#findTabByHostnameBase(url, { allowedOnly: true })
  }

  findControlledTabByHostname(url) {
    return this.#findTabByHostnameBase(url, { controlledOnly: true })
  }

  findTabByHostname(url) {
    return this.#findTabByHostnameBase(url)
  }

  touchTab(tabId) {
    this.#lastOp.set(tabId, Date.now())
  }

  getLastOperationTime(tabId) {
    return this.#lastOp.get(tabId) || 0
  }

  async loadPermissions() {
    try {
      const [localData, sessionData, liveTabs] = await Promise.all([
        chrome.storage.local.get(TAB_PERMISSIONS_LOCAL_KEY).catch(() => ({})),
        chrome.storage.session.get(TAB_PERMISSIONS_KEY).catch(() => ({})),
        chrome.tabs.query({}).catch(() => null),
      ])
      const localEntries = Array.isArray(localData?.[TAB_PERMISSIONS_LOCAL_KEY])
        ? localData[TAB_PERMISSIONS_LOCAL_KEY]
        : []
      const sessionIds = Array.isArray(sessionData?.[TAB_PERMISSIONS_KEY])
        ? sessionData[TAB_PERMISSIONS_KEY]
        : []
      const combined = [...localEntries, ...sessionIds]

      this.#allowed.clear()
      if (Array.isArray(liveTabs)) {
        const { matchedIds, validEntries } = filterMatchingTabPermissions(combined, liveTabs)
        for (const id of matchedIds) this.#allowed.add(id)
        if (validEntries.length !== localEntries.length) {
          await chrome.storage.local.set({ [TAB_PERMISSIONS_LOCAL_KEY]: validEntries }).catch(() => {})
        }
        await chrome.storage.session.set({ [TAB_PERMISSIONS_KEY]: matchedIds }).catch(() => {})
      } else {
        for (const item of combined) {
          const id = typeof item === 'number' ? item : item?.tabId
          if (typeof id === 'number' && Number.isInteger(id)) this.#allowed.add(id)
        }
      }
    } catch (err) {
      log.warn('loadPermissions failed:', err)
    }
  }

  async #persistAllowed() {
    try {
      const ids = [...this.#allowed]
      const entries = []
      for (const tabId of ids) {
        let url = this.#tabs.get(tabId)?.url || ''
        if (!url) {
          const live = await chrome.tabs.get(tabId).catch(() => null)
          url = live?.url || ''
        }
        const origin = getUrlOrigin(url)
        if (origin) entries.push({ tabId, origin })
      }
      await Promise.all([
        chrome.storage.session.set({ [TAB_PERMISSIONS_KEY]: ids }).catch(() => {}),
        chrome.storage.local.set({ [TAB_PERMISSIONS_LOCAL_KEY]: entries }).catch(() => {}),
      ])
    } catch (err) {
      log.warn('persistAllowed failed:', err)
    }
  }

  // ── Auth request (notification) lifecycle ──

  registerAuthRequest(tabId, resolve, timeoutMs = 60000) {
    this.#clearAuthRequest(tabId)
    const timer = setTimeout(() => {
      this.#resolveAuthRequest(tabId, false)
    }, timeoutMs)
    this.#authRequests.set(tabId, { resolve, timer })
  }

  #resolveAuthRequest(tabId, allowed) {
    const req = this.#authRequests.get(tabId)
    if (!req) return
    clearTimeout(req.timer)
    this.#authRequests.delete(tabId)
    try { req.resolve(allowed) } catch {}
  }

  #clearAuthRequest(tabId) {
    const req = this.#authRequests.get(tabId)
    if (!req) return
    clearTimeout(req.timer)
    this.#authRequests.delete(tabId)
  }

  // ── Chrome notification authorization ──

  getTabPermission(tabId) {
    return {
      tabId,
      allowed: this.isAllowed(tabId),
      controlled: this.isControlled(tabId),
      paused: isTabPaused(tabId),
      title: this.#tabs.get(tabId)?.title || '',
      url: this.#tabs.get(tabId)?.url || '',
    }
  }

  async requestAuthNotification(tabId) {
    if (this.isAllowed(tabId)) return this.getTabPermission(tabId)
    const info = this.#tabs.get(tabId)
    const title = info?.title || `标签 ${tabId}`
    const url = info?.url || ''
    const notifId = `pilot-auth-${tabId}`
    this.#pendingAuthTabs.add(tabId)

    // 优先在目标页与当前活跃页右上角弹出 Muse 风格悬浮授权卡片
    const displayTabIds = []
    try {
      const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => [])
      for (const t of activeTabs || []) {
        if (typeof t?.id === 'number') displayTabIds.push(t.id)
      }
    } catch { /* ignore */ }
    const shownInPage = await showAuthCard(tabId, { title, url, displayTabIds }).catch(() => false)
    if (shownInPage) {
      try { await chrome.notifications?.clear(notifId) } catch { /* ignore */ }
      return this.getTabPermission(tabId)
    }

    // 回退：当目标页与当前活跃页均为 chrome:// 等不可注入页面时使用系统通知
    try {
      await chrome.notifications.clear(notifId)
      const hasButtons = typeof chrome.notifications.onButtonClicked !== 'undefined'
      await chrome.notifications.create(notifId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: '授权智能体控制标签',
        message: `是否允许 AI 控制「${title}」？\n${url}`,
        requireInteraction: true,
        ...(hasButtons ? { buttons: [{ title: '授权' }, { title: '拒绝' }] } : {}),
      })
    } catch (err) {
      log.warn('requestAuthNotification failed:', err)
    }
    return this.getTabPermission(tabId)
  }

  #initAuthNotifications() {
    if (typeof chrome.notifications === 'undefined') return
    try {
      chrome.notifications.onButtonClicked.addListener((notifId, buttonIndex) => {
        const m = notifId.match(/^pilot-auth-(\d+)$/)
        if (!m) return
        const tabId = Number(m[1])
        if (buttonIndex === 0) this.allowTab(tabId)
        else this.revokeTab(tabId)
      })
      chrome.notifications.onClosed.addListener((notifId) => {
        const m = notifId.match(/^pilot-auth-(\d+)$/)
        if (!m) return
        this.#resolveAuthRequest(Number(m[1]), false)
      })
    } catch (err) {
      log.warn('initAuthNotifications failed:', err)
    }
  }

  // ── Agent tab tracking ──

  markAgent(tabId, retain = false) {
    const prev = this.#agentTabs.get(tabId)
    const next = retain ? TabType.RETAINED : TabType.AGENT
    this.#agentTabs.set(tabId, next)
    if (next === TabType.RETAINED && prev !== TabType.RETAINED) this.#retainedCount++
    else if (next !== TabType.RETAINED && prev === TabType.RETAINED) this.#retainedCount--
    this.touchTab(tabId)
    void startKeepAlive(tabId)
    void this.addToAgentGroup(tabId)
    void ensureHudInjected(tabId)
  }

  deleteAgent(tabId) {
    const prev = this.#agentTabs.get(tabId)
    if (prev === undefined) return
    if (prev === TabType.RETAINED) this.#retainedCount--
    this.#agentTabs.delete(tabId)
    if (!this.isAllowed(tabId)) {
      void stopKeepAlive(tabId)
      void this.#group.removeTab(tabId)
      removeHud(tabId)
    }
  }

  isAgent(tabId) { return this.#agentTabs.has(tabId) }
  isRetained(tabId) { return this.#agentTabs.get(tabId) === TabType.RETAINED }

  // ── Discovery (virtual registration) ──

  async discoverAll(isConnected) {
    const t0 = performance.now()
    // 即使中继未连接也同步本地标签（离线抓取授权依赖）
    const connected = typeof isConnected === 'function' ? isConnected() : true

    const allTabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*', 'file:///*'] })
    log.debug('discoverAll: query took', (performance.now() - t0).toFixed(1), 'ms,', allTabs.length, 'tabs')

    let count = 0
    for (const tab of allTabs) {
      if (!tab.id || this.#cancelled.has(tab.id)) continue
      if (!this.#tabs.has(tab.id)) {
        this.#registerVirtual(tab.id, tab.url, tab.title)
        count++
      } else {
        this.updateTab(tab.id, tab.url, tab.title)
      }
    }
    log.info(
      'discoverAll: registered', count, 'virtual tabs in',
      (performance.now() - t0).toFixed(1), 'ms', 'relayConnected=', connected,
    )
  }

  discover(tabId, url, title) {
    if (!this.#tabs.has(tabId) && isDebuggableUrl(url)) {
      this.#registerVirtual(tabId, url, title)
      log.debug('discover: registered virtual tab', tabId)
    }
  }

  /**
   * Update a tracked tab's URL and/or title.
   * Sends Extension.tabUpdated to the relay so the agent side stays in sync.
   */
  updateTab(tabId, url, title) {
    const entry = this.#tabs.get(tabId)
    if (!entry) return

    let changed = false
    if (url !== undefined && url !== entry.url) { entry.url = url; changed = true }
    if (title !== undefined && title !== entry.title) { entry.title = title; changed = true }
    if (!changed) return

    // 中继未连接时不发事件，仍更新本地元数据
    this.#sendToRelay({
      method: 'forwardCDPEvent',
      params: {
        method: 'Extension.tabUpdated',
        params: {
          sessionId: entry.sessionId,
          targetInfo: {
            targetId: entry.targetId, type: 'page',
            title: entry.title || '', url: entry.url || '',
            attached: entry.state === 'connected',
          },
        },
      },
    })
  }

  #registerVirtual(tabId, url, title) {
    if (this.#tabs.has(tabId) || this.#cancelled.has(tabId)) return

    const sessionId = `pilot-tab-${++_sessionSeq}-${tabId}`
    const targetId = `vtab-${tabId}`

    this.#tabs.set(tabId, { state: 'virtual', sessionId, targetId, url, title })
    this.#bySession.set(sessionId, tabId)
    this.#byTarget.set(targetId, tabId)
    this.touchTab(tabId)

    this.#sendToRelay({
      method: 'forwardCDPEvent',
      params: {
        method: 'Extension.tabDiscovered',
        params: {
          sessionId,
          targetInfo: { targetId, type: 'page', title: title || '', url: url || '', attached: false },
        },
      },
    })
  }

  // ── Lazy Attach (on-demand physical attachment) ──

  async ensureAttached(tabId) {
    if (this.#cancelled.has(tabId)) {
      log.warn('ensureAttached: tab was cancelled by user', tabId)
      throw new Error(`User denied debugger permission for tab ${tabId}`)
    }
    if (!this.isControlled(tabId)) {
      const info = this.#tabs.get(tabId)
      const title = info?.title || ''
      const url = info?.url || ''
      throw new Error(`REQUIRES_AUTH: tab ${tabId} not allowed; title=${title}; url=${url}`)
    }
    const entry = this.#tabs.get(tabId)
    if (!entry) { log.warn('ensureAttached: tab not tracked', tabId); return false }
    if (entry.state === 'connected') return true
    if (entry.state === 'attaching') {
      const p = this.#pending.get(tabId)
      if (p) return p
    }

    const promise = this.#physicalAttach(tabId, entry)
    this.#pending.set(tabId, promise)
    try { return await promise } finally { this.#pending.delete(tabId) }
  }

  async #physicalAttach(tabId, entry) {
    const t0 = performance.now()
    if (this.#shuttingDown) return false
    entry.state = 'attaching'
    log.info('physicalAttach: begin', tabId)

    try {
      if (this.#shuttingDown) return false
      const { realTargetId } = await attachDebugger(tabId)

      // Guard: tab may have been removed by clearAll/detach while we were awaiting
      if (!this.#tabs.has(tabId)) {
        log.warn('physicalAttach: tab removed during attach, cleaning up', tabId)
        void detachDebugger(tabId)
        return false
      }

      if (realTargetId && realTargetId !== entry.targetId) {
        this.#byTarget.delete(entry.targetId)
        entry.targetId = realTargetId
        this.#byTarget.set(realTargetId, tabId)
      }

      entry.state = 'connected'
      this.#lastAttached = tabId
      void startKeepAlive(tabId)
      void this.addToAgentGroup(tabId)
      if (this.isControlled(tabId)) void ensureHudInjected(tabId)

      this.#sendToRelay({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.attachedToTarget',
          params: {
            sessionId: entry.sessionId,
            targetInfo: {
              targetId: entry.targetId, type: 'page',
              title: entry.title || '', url: entry.url || '', attached: true,
            },
            waitingForDebugger: false,
          },
        },
      })

      log.info('physicalAttach: done', tabId, 'in', (performance.now() - t0).toFixed(1), 'ms')
      return true
    } catch (err) {
      log.warn('physicalAttach: failed', tabId, (performance.now() - t0).toFixed(1), 'ms', err)
      void detachDebugger(tabId)
      if (this.#tabs.has(tabId)) {
        this.#notifyRemoved(entry.sessionId)
        this.#removeEntry(tabId)
      }
      return false
    }
  }

  async attach(tabId) {
    if (this.#cancelled.has(tabId)) {
      log.warn('attach: tab was cancelled by user', tabId)
      return null
    }
    const existing = this.#tabs.get(tabId)
    if (existing?.state === 'connected') {
      log.debug('attach: already connected', tabId)
      return existing
    }

    const wasNew = !existing
    if (wasNew) {
      let url, title
      try {
        const tab = await chrome.tabs.get(tabId)
        url = tab.url; title = tab.title
      } catch { /* tab may have closed */ }
      const sessionId = `pilot-tab-${++_sessionSeq}-${tabId}`
      const targetId = `vtab-${tabId}`
      this.#tabs.set(tabId, { state: 'virtual', sessionId, targetId, url, title })
      this.#bySession.set(sessionId, tabId)
      this.#byTarget.set(targetId, tabId)
    }

    const ok = await this.ensureAttached(tabId)
    if (!ok) {
      if (wasNew && this.#tabs.has(tabId)) this.#removeEntry(tabId)
      return null
    }

    const entry = this.#tabs.get(tabId)
    return entry ? { sessionId: entry.sessionId, targetId: entry.targetId } : null
  }

  // ── Detach ──

  async detach(tabId, reason, { preserveControl = false } = {}) {
    const t0 = performance.now()
    const entry = this.#tabs.get(tabId)
    log.info('detach:', tabId, reason, 'state:', entry?.state)

    const wasPhysical = entry?.state === 'connected' || entry?.state === 'attaching'

    if (entry?.sessionId) {
      if (wasPhysical && entry.targetId) {
        this.#sendToRelay({
          method: 'forwardCDPEvent',
          params: {
            method: 'Target.detachedFromTarget',
            params: { sessionId: entry.sessionId, targetId: entry.targetId, reason },
          },
        })
      } else {
        this.#notifyRemoved(entry.sessionId)
      }
    }

    this.#removeEntry(tabId, preserveControl)

    if (wasPhysical) {
      await detachDebugger(tabId)
      log.debug('detach: chrome.debugger cleanup', tabId, (performance.now() - t0).toFixed(1), 'ms')
    }
  }

  clearAll() {
    const t0 = performance.now()
    this.#shuttingDown = true
    this.stopSessionIndicators()

    const physical = []
    for (const [tabId, entry] of this.#tabs) {
      if (entry.state === 'connected' || entry.state === 'attaching') {
        physical.push(tabId)
      }
    }

    log.info('clearAll:', this.#tabs.size, 'total,', physical.length, 'physically attached')

    for (const tabId of this.#tabs.keys()) {
      void stopKeepAlive(tabId)
    }

    this.#tabs.clear()
    this.#bySession.clear()
    this.#byTarget.clear()
    this.#childSession.clear()
    this.#childSets.clear()
    this.#pending.clear()
    this.#cancelled.clear()
    this.#allowed.clear()
    this.#lastOp.clear()
    for (const [_, req] of this.#authRequests) clearTimeout(req.timer)
    this.#authRequests.clear()
    void chrome.storage.session.remove(CANCELLED_TABS_KEY).catch(() => {})
    void chrome.storage.session.remove(TAB_PERMISSIONS_KEY).catch(() => {})
    void chrome.storage.local.remove(TAB_PERMISSIONS_LOCAL_KEY).catch(() => {})
    this.#agentTabs.clear()
    this.#retainedCount = 0
    this.#group.reset()
    this.#lastAttached = null
    this.#indicators.clear()
    cleanupAllTabQueues()
    clearAllRefs()
    cleanupAllNetworkTabs()
    cleanupAllHuds()

    const settled = detachAll(physical)
    settled.then(() => {
      this.#shuttingDown = false
      log.info('clearAll: done in', (performance.now() - t0).toFixed(1), 'ms')
    })
    return settled
  }

  // ── Debugger event handlers ──

  onDebuggerEvent(source, method, params, task) {
    const tabId = source.tabId
    if (!tabId) return
    const tab = this.#tabs.get(tabId)
    if (!tab?.sessionId) return

    const result = interceptEvent(method, tabId, params, {
      childSession: this.#childSession,
      childSets: this.#childSets,
      log,
    })

    if (result.suppress) return

    this.#sendToRelay({
      method: 'forwardCDPEvent',
      params: {
        sessionId: source.sessionId || tab.sessionId, targetId: tab.targetId, tabId, url: tab.url,
        taskId: task?.taskId, epoch: task?.epoch, method, params,
      },
    })
  }

  onDebuggerDetach(source, reason) {
    const tabId = source.tabId
    log.info('onDebuggerDetach:', tabId, reason, 'tracked:', this.#tabs.has(tabId))
    if (!tabId || !this.#tabs.has(tabId)) return
    void this.detach(tabId, reason)
  }

  // ── Private helpers ──

  #removeEntry(tabId, preserveControl = false) {
    const entry = this.#tabs.get(tabId)
    if (!entry) return
    if (entry.sessionId) this.#bySession.delete(entry.sessionId)
    if (entry.targetId) this.#byTarget.delete(entry.targetId)
    this.#tabs.delete(tabId)
    this.#indicators.removeTab(tabId)
    this.#lastOp.delete(tabId)
    this.#clearAuthRequest(tabId)
    void stopKeepAlive(tabId)
    if (!preserveControl) {
      this.#allowed.delete(tabId)
      void this.#group.removeTab(tabId)
      removeHud(tabId)
    }
    cleanupTabQueue(tabId)
    clearTabRefs(tabId)
    cleanupNetworkTab(tabId)
    if (this.#lastAttached === tabId) this.#lastAttached = null

    const children = this.#childSets.get(tabId)
    if (children) {
      for (const sid of children) this.#childSession.delete(sid)
      this.#childSets.delete(tabId)
    }
  }

  #notifyRemoved(sessionId) {
    if (!sessionId) return
    this.#sendToRelay({
      method: 'forwardCDPEvent',
      params: { method: 'Extension.tabRemoved', params: { sessionId } },
    })
  }
}
