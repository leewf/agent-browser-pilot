/**
 * AI Browser Relay — MV3 Service Worker entry point.
 *
 * Thin orchestration layer: wires up relay, tabs, and CDP modules,
 * then registers Chrome event listeners.
 *
 * CDP channel            → lib/cdp/            (WebSocket relay, tab management, CDP dispatch)
 * Content Script channel → lib/content_script/  (DOM interaction via chrome.scripting)
 */

import {
  TabManager,
  createDispatcher,
  initRelay,
  trySendToRelay,
  isRelayConnected,
  isRelayActive,
  isRelayEnabled,
  isReconnecting,
  getRelayState,
  toggle,
  disconnect,
  reconnectNow,
  connectAndAttach,
  initFromStorage,
  setRelayEnabled,
  getLogBuffer,
  ensureKeepAliveAlarm,
  handleConnectionAlarm,
} from './lib/cdp/index.js'
import { registerKeepAliveListener } from './lib/content_script/keepalive.js'
import {
  registerHudListener,
  registerAuthCardListener,
  showStatusNotice,
  dismissStatusNotice,
  ensureHudInjected,
  isTabPaused,
  pauseTab,
  resumeTab,
  removeHud,
} from './lib/content_script/hud-bridge.js'
import { RelayState, SETTINGS_KEYS, getSetting } from './lib/constants.js'
import { createLogger, setDebug } from './lib/logger.js'
import { createTaskRegistry } from './lib/cdp/tasks.js'
import { createTaskUi } from './lib/cdp/task-ui.js'
import { createScreencast } from './lib/cdp/screencast.js'

registerKeepAliveListener()
setDebug(false)

const log = createLogger('bg')

// ── Wire modules together ──

const mgr = new TabManager(trySendToRelay)
const tasks = createTaskRegistry({ storage: chrome.storage.session })
const controllers = new Map()
const screencast = createScreencast({ tasks, tabManager: mgr, send: trySendToRelay })

function signalForTab(tabId) {
  if (!controllers.has(tabId)) controllers.set(tabId, new AbortController())
  return controllers.get(tabId).signal
}

function cancelTab(tabId) {
  controllers.get(tabId)?.abort()
  controllers.delete(tabId)
  return screencast.stop(tabId)
}

function notifyTask(method, state, params = {}) {
  const tab = mgr.get(state?.tabId)
  trySendToRelay({ method: 'forwardCDPEvent', params: {
    method, params, ...state, url: state?.url || tab?.url, sessionId: tab?.sessionId, targetId: tab?.targetId,
  } })
  void chrome.runtime.sendMessage({ type: 'relayTaskUiChanged' }).catch(() => {})
}

async function releaseTask(released) {
  notifyTask('Relay.taskReleased', { taskId: released.taskId }, { tabIds: released.tabIds })
  await Promise.allSettled(released.tabIds.map(async tabId => {
    const stopped = cancelTab(tabId)
    taskUi.forgetTab(tabId)
    removeHud(tabId)
    mgr.deleteAgent(tabId)
    mgr.revokeTab(tabId)
    await stopped
    await mgr.detach(tabId, 'task-released')
  }))
}

const taskUi = createTaskUi({
  tasks,
  manager: mgr,
  notify: notifyTask,
  release: releaseTask,
  cancel: cancelTab,
  connected: isRelayConnected,
  onPauseHud: (tabId) => pauseTab(tabId),
  onResumeHud: (tabId) => resumeTab(tabId),
})
const handleCdp = createDispatcher(mgr, tasks, { signalForTab, screencast, onRelease: releaseTask, onCommand: taskUi.log })

// 三端统一暂停 / 恢复（页内 HUD ↔ Popup 交还控制权卡 ↔ Side Panel 任务控制台）
async function pauseControlledTab(tabId, action = 'takeover') {
  await tasks.ready
  const taskId = tasks.ownerOf(tabId)
  if (taskId) {
    await taskUi.handle({ action, taskId, tabId })
    return
  }
  pauseTab(tabId)
  void chrome.runtime.sendMessage({ type: 'relayTaskUiChanged' }).catch(() => {})
}

async function resumeControlledTab(tabId) {
  await tasks.ready
  const taskId = tasks.ownerOf(tabId)
  if (taskId) {
    await taskUi.handle({ action: 'resume', taskId, tabId })
    return
  }
  resumeTab(tabId)
  void chrome.runtime.sendMessage({ type: 'relayTaskUiChanged' }).catch(() => {})
}

registerHudListener({
  onPause: (tabId) => { void pauseControlledTab(tabId, 'takeover').catch((e) => log.warn('HUD pause failed:', e?.message || e)) },
  onResume: (tabId) => { void resumeControlledTab(tabId).catch((e) => log.warn('HUD resume failed:', e?.message || e)) },
  onRevoke: (tabId) => {
    void (async () => {
      await tasks.ready
      const taskId = tasks.ownerOf(tabId)
      if (taskId) {
        await releaseTask(tasks.release({ taskId, tabId })).catch(() => {})
      } else {
        mgr.revokeTab(tabId)
      }
    })()
  },
})

registerAuthCardListener({
  onDecision: (targetTabId, allowed) => {
    if (!mgr.hasPendingAuth(targetTabId)) return
    if (allowed) mgr.allowTab(targetTabId)
    else mgr.revokeTab(targetTabId)
    void chrome.runtime.sendMessage({ type: 'relayTaskUiChanged' }).catch(() => {})
  },
  onNoticeAction: (action) => {
    if (action === 'reconnect') {
      void reconnectNow().catch((e) => log.warn('reconnectNow failed:', e?.message || e))
    }
  },
})

initRelay({
  capabilities: ['screencast'],
  async onMessage(msg, signal) {
    return handleCdp(msg, signal)
  },
  onNotice(kind) {
    void showStatusNotice(kind).catch((e) => log.warn('showStatusNotice failed:', e?.message || e))
  },
  async onShutdown(reason) {
    log.info('onShutdown callback:', reason)
    await tasks.ready
    for (const controller of controllers.values()) controller.abort()
    controllers.clear()
    const paused = tasks.pauseAll()
    for (const state of paused) notifyTask('Relay.taskPaused', state)
    await screencast.stopAll()
    if (reason !== 'disabled') {
      await Promise.allSettled(Array.from(mgr.entries(), ([id]) => mgr.detach(id, reason, { preserveControl: true })))
      return
    }
    await tasks.clear()
    let dissolveGroup = false
    if (reason === 'disabled') {
      const shouldClose = await getSetting(SETTINGS_KEYS.CLOSE_GROUP_ON_DISABLE)
      log.info('onShutdown: closeGroupOnDisable setting =', shouldClose)
      if (shouldClose) {
        log.info('onShutdown: dissolving agent tab group per user setting')
        dissolveGroup = true
      }
    }
    await mgr.shutdown({ dissolveGroup })
    log.info('onShutdown: done, dissolveGroup =', dissolveGroup)
  },
  async onConnected() {
    dismissStatusNotice()
    log.info('onConnected callback: discovering tabs (lazy attach)')
    await mgr.loadCancelled()
    await mgr.loadPermissions()
    mgr.startSessionIndicators()
    await mgr.discoverAll(isRelayConnected)
  },
  installDebuggerListeners() {
    chrome.debugger.onEvent.addListener((source, method, params) => {
      if (method === 'Page.screencastFrame' && screencast.frame(source, params)) return
      const task = tasks.getTab(source.tabId)
      if (task && (task.paused || !['Page.loadEventFired', 'Page.domContentEventFired', 'Inspector.detached'].includes(method))) return
      mgr.onDebuggerEvent(source, method, params, task)
    })
    chrome.debugger.onDetach.addListener((source, reason) => {
      log.info('chrome.debugger.onDetach:', source.tabId, reason)
      mgr.onDebuggerDetach(source, reason)
      if (source.tabId) {
        void cancelTab(source.tabId)
        if (reason === 'canceled_by_user') {
          mgr.markCancelled(source.tabId)
          pauseTab(source.tabId)
          void tasks.ready.then(() => {
            const state = tasks.getTab(source.tabId)
            if (state && !state.paused) notifyTask('Relay.taskPaused', tasks.takeOver(source.tabId) || state)
          })
        }
      }
    })
  },
})

// ── Helpers ──

async function handleToggle() {
  log.info('handleToggle: state =', getRelayState())
  if (getRelayState() === RelayState.DISABLED) {
    await toggle()
  } else {
    await disconnect()
  }
  log.info('handleToggle: done, state =', getRelayState())
}

// ── Event listeners ──

function observeNavigation(tabId, url, emit = false) {
  void tasks.ready.then(() => {
    const prior = tasks.getTab(tabId)
    if (!prior || prior.paused) return
    const current = tasks.observeUrl(tabId, url)
    if (current?.paused) {
      void cancelTab(tabId)
      notifyTask('Relay.taskPaused', current, { reason: 'origin-changed' })
    } else if (emit && current) {
      notifyTask('Relay.targetNavigated', { ...current, url })
    }
  })
}

chrome.webNavigation.onCommitted.addListener(({ tabId, url, frameId }) => {
  if (frameId === 0) observeNavigation(tabId, url, true)
})
chrome.webNavigation.onHistoryStateUpdated.addListener(({ tabId, url, frameId }) => {
  if (frameId === 0) observeNavigation(tabId, url, true)
})
chrome.webNavigation.onCompleted.addListener(({ tabId, url, frameId }) => {
  if (frameId !== 0) return
  void tasks.ready.then(() => {
    const state = tasks.getTab(tabId)
    if (!state || state.paused) return
    try {
      tasks.assertAccess({ ...state, url })
      notifyTask('Relay.targetReady', { ...state, url })
    } catch { /* do not forward out-of-origin navigation */ }
  })
})
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId, url }) => {
  void tasks.ready.then(() => {
    const source = tasks.getTab(sourceTabId)
    if (!source || source.paused || !isRelayConnected()) return
    try {
      const origin = new URL(url).origin
      if (origin === 'null' || origin !== source.origin || tasks.ownerOf(tabId)) return
      const state = tasks.bind({ taskId: source.taskId, tabId, url, createdByTask: true })
      mgr.markAgent(tabId)
      mgr.discover(tabId, url)
      void mgr.addToAgentGroup(tabId).catch(() => {})
      notifyTask('Relay.targetCreated', state, { sourceTabId })
    } catch { /* 无效 URL、暂停或任务状态变化时保持标签独立 */ }
  })
})

function openRelayPanel(windowId) {
  if (Number.isInteger(windowId) && chrome.sidePanel?.open) {
    void chrome.sidePanel.open({ windowId }).catch(error => log.warn('打开侧栏失败', error.message))
  }
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'open-relay-panel') openRelayPanel(tab?.windowId)
})
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'open-relay-panel') openRelayPanel(tab?.windowId)
})

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' || changeInfo.url || changeInfo.title) {
    mgr.discover(tabId, tab.url, tab.title)
  }

  if (changeInfo.url) observeNavigation(tabId, changeInfo.url)
  if (!isRelayConnected()) return

  if (mgr.has(tabId) && (changeInfo.title || changeInfo.url)) {
    mgr.updateTab(tabId, changeInfo.url, changeInfo.title)
  }

  // 页面刷新或同源/跨页跳转完成后自动重注入常驻 HUD，避免控制状态条消失
  if (changeInfo.status === 'complete' && (mgr.isControlled(tabId) || tasks.getTab(tabId))) {
    void ensureHudInjected(tabId)
  }
})

chrome.tabs.onRemoved.addListener((tabId) => {
  void cancelTab(tabId)
  void tasks.ready.then(() => {
    const state = tasks.getTab(tabId)
    if (state) notifyTask('Relay.targetClosed', state)
    tasks.removeTab(tabId)
    taskUi.forgetTab(tabId)
    mgr.deleteAgent(tabId)
    mgr.removeCancelled(tabId)
    if (mgr.has(tabId)) void mgr.detach(tabId, 'tab-closed')
  })
})

// Keep-alive alarm: created conditionally, cleared on disconnect.
void (async () => {
  if (await isRelayEnabled()) {
    ensureKeepAliveAlarm()
  }
})()

chrome.alarms.onAlarm.addListener((alarm) => {
  // Let connection module handle reconnect / disconnect-notify alarms
  if (handleConnectionAlarm(alarm.name)) return

  // Let session indicators handle idle-check alarm
  if (mgr.handleIndicatorAlarm(alarm.name)) return

})

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await initFromStorage()
    if (!(await isRelayEnabled())) return
    log.info('browser started with relay enabled, attempting connection')
    await connectAndAttach()
  })()
})

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'relayTaskUi') {
    if (sender.url !== chrome.runtime.getURL('pages/panel.html')) {
      sendResponse({ ok: false, error: '该操作仅可从中继侧栏发起' })
      return false
    }
    void taskUi.handle(msg).then(sendResponse, error => sendResponse({ ok: false, error: error.message }))
    return true
  }
  if (msg?.type === 'getRelayStatus') {
    sendResponse({
      state: getRelayState(),
      connected: isRelayConnected(),
      active: isRelayActive(),
      reconnecting: isReconnecting(),
      attachedTabs: mgr.size,
      agentTabs: mgr.agentTabCount,
      retainedTabs: mgr.retainedTabCount,
    })
    return false
  }
  if (msg?.type === 'toggleRelay') {
    handleToggle()
      .then(() => {
        try { sendResponse({ state: getRelayState() }) } catch { /* channel closed */ }
      })
      .catch((e) => {
        log.error('handleToggle failed:', e)
        try { sendResponse({ state: getRelayState(), error: e?.message }) } catch { /* channel closed */ }
      })
    return true
  }
  if (msg?.type === 'getTabList') {
    void (async () => {
      await mgr.loadPermissions()
      await mgr.discoverAll(() => isRelayConnected())
      const tabs = []
      for (const [tabId, entry] of mgr.entries()) {
        tabs.push({
          tabId,
          state: entry.state,
          sessionId: entry.sessionId,
          targetId: entry.targetId,
          url: entry.url || '',
          title: entry.title || '',
          isAgent: mgr.isAgent(tabId),
          isRetained: mgr.isRetained(tabId),
          isAllowed: mgr.isAllowed(tabId),
          isPaused: isTabPaused(tabId) || Boolean(tasks.getTab(tabId)?.paused),
          lastOperationTime: mgr.getLastOperationTime(tabId),
        })
      }
      sendResponse({ tabs })
    })()
    return true
  }
  if (msg?.type === 'setTabPermission') {
    void (async () => {
      const tabId = msg.tabId
      if (!mgr.has(tabId)) {
        const tab = await chrome.tabs.get(tabId).catch(() => null)
        if (tab) mgr.discover(tabId, tab.url, tab.title)
      }
      if (msg.allowed) mgr.allowTab(tabId)
      else mgr.revokeTab(tabId)
      sendResponse({ ok: true, controlled: mgr.isControlled(tabId) })
    })()
    return true
  }
  if (msg?.type === 'pauseTab') {
    void pauseControlledTab(msg.tabId, 'pause').then(
      () => sendResponse({ ok: true, paused: true }),
      (e) => sendResponse({ ok: false, error: e?.message }),
    )
    return true
  }
  if (msg?.type === 'resumeTab') {
    void resumeControlledTab(msg.tabId).then(
      () => sendResponse({ ok: true, paused: false }),
      (e) => sendResponse({ ok: false, error: e?.message }),
    )
    return true
  }
  if (msg?.type === 'getLogs') {
    sendResponse({ logs: getLogBuffer(msg.limit || 100) })
    return false
  }
})

// 扩展启动时同步本地标签（支持 Agent 离线抓取）
void (async () => {
  await tasks.ready
  await mgr.loadPermissions()
  for (const task of tasks.list()) {
    for (const member of task.tabs) {
      const tab = await chrome.tabs.get(member.tabId).catch(() => null)
      if (!tab) tasks.removeTab(member.tabId)
      else if (member.createdByTask) mgr.markAgent(member.tabId)
    }
  }
  await mgr.discoverAll(() => isRelayConnected())
})()

chrome.runtime.onInstalled.addListener((details) => {
  void (async () => {
    await chrome.contextMenus.removeAll()
    chrome.contextMenus.create({ id: 'open-relay-panel', title: '打开 Agent Browser Pilot', contexts: ['page', 'action'] })
    if (details.reason === 'install') {
      await setRelayEnabled(true)
      void chrome.runtime.openOptionsPage()
    }
    ensureKeepAliveAlarm()
    log.info('onInstalled:', details.reason, '— attempting connection')
    await connectAndAttach()
  })()
})
