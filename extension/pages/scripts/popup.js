import { RelayState } from '../../lib/constants.js'

// 保持 popup 与 Service Worker 的长连接，防止 MV3 休眠导致 WebSocket 断开
chrome.runtime.connect({ name: 'pilot-keepalive' })

const statusCard = document.getElementById('status-card')
const label = document.getElementById('label')
const toggle = document.getElementById('toggle')
const meta = document.getElementById('meta')
const tabsSection = document.getElementById('tabs-section')
const tabsHeader = document.getElementById('tabs-header')
const tabsList = document.getElementById('tabs-list')
const takeoverCard = document.getElementById('takeover-card')
const takeoverDesc = document.getElementById('takeover-desc')
const takeoverResume = document.getElementById('takeover-resume')
const takeoverKeep = document.getElementById('takeover-keep')
let activePausedTabId = null

const STATE_LABELS = {
  [RelayState.DISABLED]: '未启用',
  [RelayState.DISCONNECTED]: '连接中…',
  [RelayState.CONNECTED]: '已连接',
}

const ARROW_SVG =
  '<svg class="tab-go" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4.5 2.5l4 3.5-4 3.5"/></svg>'

function escapeHtml(str) {
  const div = document.createElement('div')
  div.appendChild(document.createTextNode(str))
  return div.innerHTML
}

function render(status) {
  const state = status?.state || RelayState.DISABLED
  statusCard.dataset.state = state
  label.textContent = STATE_LABELS[state] || '未知'

  if (!toggleBusy) {
    toggle.checked = state !== RelayState.DISABLED
  }

  meta.innerHTML = ''
  if (status?.attachedTabs > 0) {
    addChip(`${status.attachedTabs}`, '个标签', 'tabs')
  }
  if (status?.agentTabs > 0) {
    const nonRetained = status.agentTabs - (status.retainedTabs || 0)
    if (nonRetained > 0) addChip(`${nonRetained}`, '代理', 'agent')
    if (status.retainedTabs > 0) addChip(`${status.retainedTabs}`, '保留', 'retained')
  }
}

function addChip(num, text, kind) {
  const chip = document.createElement('span')
  chip.className = `chip chip-${kind}`
  chip.innerHTML = `<span class="chip-num">${num}</span> ${text}`
  meta.appendChild(chip)
}

function tabSortKey(t) {
  if (t.isRetained) return 0
  if (t.isAgent) return 1
  return 2
}

function renderTakeover(tabs) {
  const paused = (tabs || []).find((t) => t.isPaused)
  if (!paused) {
    activePausedTabId = null
    takeoverCard.dataset.visible = 'false'
    return
  }
  activePausedTabId = paused.tabId
  let host = paused.title || `标签 ${paused.tabId}`
  try {
    if (paused.url) host = new URL(paused.url).hostname || host
  } catch { /* ignore */ }
  takeoverDesc.textContent = `${host} 标签页中的 AI 已暂停，因为现在是你在控制。`
  takeoverCard.dataset.visible = 'true'
}

takeoverResume.addEventListener('click', async () => {
  if (!activePausedTabId) return
  await chrome.runtime.sendMessage({ type: 'resumeTab', tabId: activePausedTabId })
  void refresh()
})

takeoverKeep.addEventListener('click', () => {
  window.close()
})

function renderTabs(tabs) {
  renderTakeover(tabs)
  if (tabs) tabs.sort((a, b) => tabSortKey(a) - tabSortKey(b))
  const hasTabs = tabs && tabs.length > 0
  tabsSection.dataset.empty = String(!hasTabs)

  if (!hasTabs) {
    tabsList.innerHTML = ''
    return
  }

  tabsList.innerHTML = ''
  tabs.forEach((tab) => {
    const el = document.createElement('div')
    el.className = 'tab-item'
    el.dataset.allowed = String(!!tab.isAllowed)
    el.dataset.paused = String(!!tab.isPaused)
    el.addEventListener('click', () => {
      chrome.tabs.update(tab.tabId, { active: true })
      if (tab.windowId) chrome.windows.update(tab.windowId, { focused: true })
      window.close()
    })

    const displayTitle = tab.title || tab.url || `标签 ${tab.tabId}`
    const safeTitle = escapeHtml(displayTitle)
    const safeState = escapeHtml(tab.state || 'virtual')
    let badge = ''
    if (tab.isPaused) {
      badge = '<span class="tab-badge tab-badge-paused">已暂停</span>'
    } else if (tab.isAllowed) {
      badge = '<span class="tab-badge" style="background: var(--green-soft); color: var(--green);">授权</span>'
    } else if (tab.isAgent && !tab.isRetained) {
      badge = '<span class="tab-badge tab-badge-agent">代理</span>'
    } else if (tab.isRetained) {
      badge = '<span class="tab-badge tab-badge-retained">保留</span>'
    }

    const authBtn = document.createElement('button')
    authBtn.type = 'button'
    authBtn.className = 'tab-auth-btn'
    authBtn.dataset.allowed = String(!!tab.isAllowed)
    authBtn.textContent = tab.isAllowed ? '关闭授权' : '开启授权'
    authBtn.addEventListener('click', async (e) => {
      e.stopPropagation()
      const next = !tab.isAllowed
      await chrome.runtime.sendMessage({ type: 'setTabPermission', tabId: tab.tabId, allowed: next })
      void refresh()
    })

    el.innerHTML =
      `<span class="tab-dot" data-state="${safeState}"></span>` +
      `<span class="tab-title" title="${safeTitle}">${safeTitle}</span>` +
      badge +
      ARROW_SVG
    el.insertBefore(authBtn, el.lastElementChild)
    tabsList.appendChild(el)
  })
}

tabsHeader.addEventListener('click', () => {
  const isOpen = tabsSection.dataset.open === 'true'
  tabsSection.dataset.open = String(!isOpen)
})

async function refresh() {
  try {
    const [status, tabResp] = await Promise.all([
      chrome.runtime.sendMessage({ type: 'getRelayStatus' }),
      chrome.runtime.sendMessage({ type: 'getTabList' }),
    ])
    render(status)
    renderTabs(tabResp?.tabs)
  } catch {
    render(null)
    renderTabs([])
  }
}

let toggleBusy = false
toggle.addEventListener('change', async () => {
  if (toggleBusy) return
  toggleBusy = true
  try {
    await chrome.runtime.sendMessage({ type: 'toggleRelay' })
    await refresh()
  } finally {
    toggleBusy = false
  }
})

document.getElementById('open-settings').addEventListener('click', () => {
  chrome.runtime.openOptionsPage()
  window.close()
})

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ('relayEnabled' in changes || '_relayState' in changes)) {
    void refresh()
  }
})

void refresh()
setInterval(() => void refresh(), 3000)
