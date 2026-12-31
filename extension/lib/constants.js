/**
 * Shared constants for the AI Browser Relay extension.
 */

/** 在 manifest、通知、工具栏标题等处展示的扩展名称 */
export const EXTENSION_DISPLAY_NAME = 'Agent Browser Pilot'

export const DEFAULT_CONTROL_PORT = 9234
export const RELAY_PORT_OFFSET = 2

const MAX_CONTROL_PORT = 65535 - RELAY_PORT_OFFSET

export function clampPort(value) {
  const n = Number.parseInt(String(value || ''), 10)
  if (!Number.isFinite(n) || n <= 0 || n > MAX_CONTROL_PORT) return DEFAULT_CONTROL_PORT
  return n
}

export function computeRelayPort(controlPort) {
  return clampPort(controlPort) + RELAY_PORT_OFFSET
}

export const RelayState = Object.freeze({
  DISABLED: 'disabled',
  DISCONNECTED: 'disconnected',
  CONNECTED: 'connected',
})

export const TabType = Object.freeze({
  USER: 'user',
  AGENT: 'agent',
  RETAINED: 'retained',
})

/** 工具栏圆点颜色；选项页 Status Indicators 图例与此一致（琥珀 #F59E0B、绿 #22C55E） */
export const STATE_UI = {
  [RelayState.DISABLED]:     { dotColor: null,      title: `${EXTENSION_DISPLAY_NAME} — 已关闭` },
  [RelayState.DISCONNECTED]: { dotColor: '#F59E0B', title: `${EXTENSION_DISPLAY_NAME} — 连接中…` },
  [RelayState.CONNECTED]:    { dotColor: '#22C55E', title: `${EXTENSION_DISPLAY_NAME} — 已连接` },
}

export const STATE_TEXT = {
  [RelayState.DISABLED]:     { label: '未启用', detail: '打开上方开关或工具栏图标以启用中继。' },
  [RelayState.DISCONNECTED]: { label: '连接中…', detail: '中继已启用，正在尝试连接…' },
  [RelayState.CONNECTED]:    { label: '已连接',   detail: '中继已就绪 — 智能体可控制本浏览器。' },
}

// ── Settings keys ──

export const SETTINGS_KEYS = Object.freeze({
  CLOSE_GROUP_ON_DISABLE: 'closeGroupOnDisable',
})

export async function getSetting(key, defaultValue = false) {
  const stored = await chrome.storage.local.get([key])
  return stored[key] ?? defaultValue
}

export async function setSetting(key, value) {
  await chrome.storage.local.set({ [key]: value })
}
