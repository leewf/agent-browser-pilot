const CONTROL_ACTIONS = ['takeover', 'pause', 'resume', 'stop']
const TASK_ACTIONS = [...CONTROL_ACTIONS, 'preview']
const ACTIONS_BY_STATUS = new Map([
  ['running', ['takeover', 'pause', 'stop', 'preview']],
  ['paused', ['takeover', 'resume', 'stop', 'preview']],
  ['taken_over', ['resume', 'stop', 'preview']],
])

const PREVIEW_DATA_URL = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/
const MAX_PREVIEW_LENGTH = 16 * 1024 * 1024

function text(value) {
  return typeof value === 'string' ? value : ''
}

function tabId(value) {
  return Number.isInteger(value) && value >= 0 ? value : null
}

export function getTaskActions(task) {
  if (Array.isArray(task?.availableActions)) {
    return TASK_ACTIONS.filter((action) => task.availableActions.includes(action))
  }
  return ACTIONS_BY_STATUS.get(task?.status) ?? []
}

export function getPreviewRestriction(task, selectedTabId) {
  const tab = task.tabs.find((item) => item.tabId === (selectedTabId ?? task.tabId))
  if (tab?.paused) return '所选标签已暂停。'
  const url = tab?.url || (selectedTabId === undefined ? task.tabUrl : '')
  if (url && !url.startsWith('https://')) return '预览仅适用于 HTTPS 页面。'
  if (!getTaskActions(task).includes('preview')) return '当前任务无法获取预览。'
  return ''
}

function normalizeTabs(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const tabs = []
  for (const tab of value) {
    const id = tabId(tab?.tabId)
    if (id === null || seen.has(id)) continue
    seen.add(id)
    tabs.push({
      tabId: id,
      title: text(tab.title),
      url: text(tab.url),
      epoch: Number.isInteger(tab.epoch) ? tab.epoch : null,
      paused: tab.paused === true,
    })
  }
  return tabs
}

function normalizeTrace(value) {
  if (!Array.isArray(value)) return []
  return value.filter((event) => text(event?.message)).slice(-20).map(({ at, message }) => ({
    at: typeof at === 'number' ? at : text(at),
    message,
  }))
}

export function normalizeTasks(value) {
  if (!Array.isArray(value)) return []
  const tasks = []
  const seen = new Set()
  for (const task of value) {
    const id = text(task?.id)
    if (!id.trim() || seen.has(id)) continue
    seen.add(id)
    tasks.push({
      id,
      title: text(task.title) || id,
      status: text(task.status),
      tabId: tabId(task.tabId),
      tabTitle: text(task.tabTitle),
      tabUrl: text(task.tabUrl),
      updatedAt: typeof task.updatedAt === 'number' ? task.updatedAt : text(task.updatedAt),
      lastAction: text(task.lastAction),
      lastError: text(task.lastError),
      availableActions: getTaskActions(task),
      tabs: normalizeTabs(task.tabs),
      trace: normalizeTrace(task.trace),
    })
  }
  return tasks
}

async function request(send, action, fields, fallback) {
  const response = await send({ type: 'relayTaskUi', action, ...fields })
  if (response?.ok !== true) throw new Error(text(response?.error) || fallback)
  return response
}

export async function requestTasks(send) {
  const response = await request(send, 'list', {}, '无法读取任务列表')
  if (!Array.isArray(response.tasks)) throw new Error('任务列表响应无效')
  return normalizeTasks(response.tasks)
}

export async function requestTaskAction(send, action, taskId) {
  if (!CONTROL_ACTIONS.includes(action) || !text(taskId).trim()) throw new Error('任务操作无效')
  await request(send, action, { taskId }, '无法执行任务操作')
}

export async function requestPreview(send, taskId, selectedTabId) {
  if (!text(taskId).trim()) throw new Error('任务标识无效')
  const fields = { taskId }
  if (tabId(selectedTabId) !== null) fields.tabId = selectedTabId
  const response = await request(send, 'preview', fields, '无法获取任务预览')
  const dataUrl = text(response.dataUrl)
  if (dataUrl.length > MAX_PREVIEW_LENGTH || !PREVIEW_DATA_URL.test(dataUrl)) {
    throw new Error('预览图片格式无效或大小超限')
  }
  return dataUrl
}
