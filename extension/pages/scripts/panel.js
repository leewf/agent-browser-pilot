import { RelayState } from '../../lib/constants.js'
import { getPreviewRestriction, requestTasks, requestTaskAction, requestPreview } from './panel-api.mjs'

const REFRESH_INTERVAL = 3000
const TASK_STATES = new Map([
  ['queued', ['等待中', 'quiet']],
  ['pending', ['等待中', 'quiet']],
  ['running', ['运行中', 'active']],
  ['paused', ['已暂停', 'warning']],
  ['taken_over', ['已接管', 'warning']],
  ['stopped', ['已停止', 'quiet']],
  ['completed', ['已完成', 'active']],
  ['failed', ['失败', 'error']],
])
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })
const $ = (id) => document.getElementById(id)
const send = async (message) => chrome.runtime.sendMessage(message)
const actionButtons = Array.from(document.querySelectorAll('#task-actions button'))
const taskRows = new Map()

let relay = null
let connectionBusy = false
let tasks = []
let tasksReady = false
let taskError = ''
let taskBusy = false
let taskRevision = 0
let selectedTaskId = null
let selectedTabId
let detailTabsKey
let detailTrackingKey
let detailTraceKey
let previewRevision = 0
let previewBusy = false
let refreshTimer
let refreshPending = false
let refreshAgain = false

function writeText(node, value) {
  if (node.textContent !== value) node.textContent = value
}

function message(id, value, error = false) {
  const element = $(id)
  writeText(element, value)
  element.dataset.error = String(error)
  element.hidden = !value
}

function errorText(error, fallback) {
  return error?.message || fallback
}

function renderConnection() {
  let label = '连接状态不可用'
  let detail = '可刷新重试。'
  let tone = 'quiet'
  if (relay?.state === RelayState.CONNECTED) {
    label = '中继已连接'
    detail = `已附加 ${Number.isInteger(relay.attachedTabs) ? relay.attachedTabs : 0} 个标签`
    tone = 'active'
  } else if (relay?.state === RelayState.DISCONNECTED) {
    label = relay.reconnecting ? '正在重连' : '中继未连接'
    detail = relay.reconnecting ? '正在恢复与本机桥接的连接。' : '可检查本机桥接服务。'
    tone = 'warning'
  } else if (relay?.state === RelayState.DISABLED) {
    label = '中继未启用'
    detail = '启用后连接本机桥接。'
  }
  $('connection-status').dataset.tone = tone
  writeText($('connection-label'), label)
  writeText($('connection-detail'), detail)
  const button = $('toggle-relay')
  button.disabled = connectionBusy || !relay
  let buttonLabel = '切换中继'
  if (connectionBusy) buttonLabel = '处理中…'
  else if (relay) buttonLabel = relay.state === RelayState.DISABLED ? '启用中继' : '关闭中继'
  writeText(button, buttonLabel)
}

function stateLabel(status, node) {
  const [label, tone] = TASK_STATES.get(status) ?? ['状态未知', 'quiet']
  writeText(node, label)
  node.dataset.tone = tone
}

function formatTime(value) {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : timeFormat.format(date)
}

function currentTask() {
  return tasks.find((task) => task.id === selectedTaskId)
}

function currentTab(task) {
  return task.tabs.find((tab) => tab.tabId === (selectedTabId ?? task.tabId))
}

function makeTaskRow(id) {
  const row = document.createElement('li')
  const button = document.createElement('button')
  const title = document.createElement('span')
  const status = document.createElement('span')
  button.type = 'button'
  button.className = 'task-row'
  title.className = 'task-name'
  status.className = 'state'
  button.append(title, status)
  button.addEventListener('click', () => selectTask(id))
  row.append(button)
  const entry = { row, button, title, status }
  taskRows.set(id, entry)
  return entry
}

function renderTaskList() {
  const list = $('tasks-list')
  const ids = new Set(tasks.map((task) => task.id))
  for (const [id, entry] of taskRows) {
    if (ids.has(id)) continue
    entry.row.remove()
    taskRows.delete(id)
  }
  tasks.forEach((task, index) => {
    const { row, button, title, status } = taskRows.get(task.id) ?? makeTaskRow(task.id)
    writeText(title, task.title)
    stateLabel(task.status, status)
    button.setAttribute('aria-current', String(task.id === selectedTaskId))
    const rowAtIndex = list.children[index]
    if (rowAtIndex !== row) list.insertBefore(row, rowAtIndex ?? null)
  })
  message('task-count', tasksReady || tasks.length ? String(tasks.length) : '')
  list.hidden = tasks.length === 0
  const emptyText = tasksReady && !tasks.length ? '还没有浏览器任务。' : ''
  message('tasks-message', taskError || emptyText || (tasksReady ? '' : '正在读取任务…'), Boolean(taskError))
}

function invalidatePreview() {
  previewRevision++
  previewBusy = false
  $('preview-image').removeAttribute('src')
  $('preview-figure').hidden = true
  message('preview-status', '')
}

function resetSelection(id) {
  selectedTaskId = id
  selectedTabId = undefined
  detailTabsKey = detailTrackingKey = detailTraceKey = undefined
  invalidatePreview()
  message('task-feedback', '')
  $('stop-confirm').hidden = true
  $('trace').open = false
}

function selectTask(id) {
  if (selectedTaskId === id) return
  resetSelection(id)
  renderTaskList()
  renderTaskDetail()
  taskRows.get(id)?.button.focus()
}

function renderTaskTarget(task) {
  if (selectedTabId !== undefined && !task.tabs.some((tab) => tab.tabId === selectedTabId)) {
    selectedTabId = undefined
    invalidatePreview()
  }
  const select = $('task-tab')
  const key = JSON.stringify([task.tabId, task.tabTitle, task.tabs])
  if (key !== detailTabsKey) {
    detailTabsKey = key
    const option = document.createElement('option')
    const mainTab = task.tabs.find((tab) => tab.tabId === task.tabId)
    const title = task.tabTitle || mainTab?.title
    option.textContent = title ? `主标签 · ${title}` : '主标签'
    option.value = ''
    const options = [option]
    for (const tab of task.tabs) {
      if (tab.tabId === task.tabId) continue
      const item = document.createElement('option')
      item.value = String(tab.tabId)
      item.textContent = `${tab.title || tab.url || `标签 ${tab.tabId}`}${tab.paused ? '（已暂停）' : ''}`
      options.push(item)
    }
    select.replaceChildren(...options)
    select.disabled = options.length === 1
  }
  select.value = selectedTabId === undefined ? '' : String(selectedTabId)
  $('task-target').hidden = task.tabId === null && !task.tabs.length && !task.tabTitle && !task.tabUrl
  const url = currentTab(task)?.url || (selectedTabId === undefined ? task.tabUrl : '')
  message('task-url', url)
}

function renderTracking(task) {
  const tab = currentTab(task)
  const details = [
    ['最近操作', task.lastAction],
    ['更新时间', formatTime(task.updatedAt)],
    ['标签状态', tab?.paused ? '已暂停' : ''],
    ['最近错误', task.lastError],
  ].filter(([, value]) => value)
  if (!details.length) details.push(['最近操作', '暂无记录'])
  const trackingKey = JSON.stringify(details)
  if (trackingKey !== detailTrackingKey) {
    detailTrackingKey = trackingKey
    const entries = details.flatMap(([label, value]) => {
      const term = document.createElement('dt')
      const description = document.createElement('dd')
      term.textContent = label
      description.textContent = value
      return [term, description]
    })
    $('tracking').replaceChildren(...entries)
  }
  const traceKey = JSON.stringify(task.trace)
  if (traceKey === detailTraceKey) return
  detailTraceKey = traceKey
  $('trace').hidden = task.trace.length === 0
  writeText($('trace-count'), String(task.trace.length))
  const items = task.trace.slice().reverse().map((event) => {
    const item = document.createElement('li')
    const time = document.createElement('span')
    const eventText = document.createElement('span')
    time.className = 'trace-time'
    time.textContent = formatTime(event.at)
    eventText.textContent = event.message
    item.append(time, eventText)
    return item
  })
  $('trace-list').replaceChildren(...items)
}

function renderTaskDetail() {
  const task = currentTask()
  $('task-detail').hidden = !task
  if (!task) return
  writeText($('task-title'), task.title)
  stateLabel(task.status, $('task-state'))
  renderTaskTarget(task)
  renderTracking(task)
  const canAct = tasksReady && !taskBusy
  for (const button of actionButtons) {
    button.disabled = !canAct || !task.availableActions.includes(button.dataset.action)
  }
  if (!task.availableActions.includes('stop') || !tasksReady) $('stop-confirm').hidden = true
  $('confirm-stop').disabled = !canAct
  const restriction = tasksReady ? getPreviewRestriction(task, selectedTabId) : ''
  message('preview-availability', restriction)
  const preview = $('preview-button')
  preview.disabled = !canAct || previewBusy || Boolean(restriction)
  const previewLabel = $('preview-figure').hidden ? '获取预览' : '更新预览'
  writeText(preview, previewBusy ? '获取中…' : previewLabel)
}

function previewTarget(task) {
  if (!task) return ''
  const tab = currentTab(task)
  return JSON.stringify([
    tab?.tabId ?? task.tabId,
    tab?.url || task.tabUrl,
    tab?.epoch,
    getPreviewRestriction(task, selectedTabId),
  ])
}

function applyTaskList(updatedTasks) {
  const previousTarget = previewTarget(currentTask())
  tasks = updatedTasks
  taskError = ''
  tasksReady = true
  const task = currentTask()
  if (!task && (selectedTaskId !== null || tasks.length)) {
    resetSelection(tasks[0]?.id ?? null)
  } else if (previousTarget !== previewTarget(task)) {
    invalidatePreview()
  }
  renderTaskList()
  renderTaskDetail()
}

async function refresh() {
  if (document.hidden) return
  if (refreshPending) {
    refreshAgain = true
    return
  }
  refreshPending = true
  const revision = taskRevision
  try {
    await Promise.all([
      send({ type: 'getRelayStatus' }).then((response) => {
        relay = Object.values(RelayState).includes(response?.state) ? response : null
      }).catch(() => { relay = null }).finally(renderConnection),
      requestTasks(send).then((value) => {
        if (revision === taskRevision) applyTaskList(value)
      }).catch((error) => {
        if (revision !== taskRevision) return
        tasksReady = false
        taskError = `无法刷新任务：${errorText(error, '后台未响应')}`
        invalidatePreview()
        renderTaskList()
        renderTaskDetail()
      }),
    ])
  } finally {
    refreshPending = false
    if (refreshAgain) {
      refreshAgain = false
      void refresh()
    }
  }
}

async function changeRelay() {
  if (connectionBusy || !relay) return
  connectionBusy = true
  message('notice', '')
  renderConnection()
  try {
    const response = await send({ type: 'toggleRelay' })
    if (!response || response.error) throw new Error(response?.error || '后台未响应')
    relay = { ...relay, ...response }
  } catch (error) {
    message('notice', `无法切换中继：${errorText(error, '后台未响应')}`, true)
  } finally {
    connectionBusy = false
    renderConnection()
    void refresh()
  }
}

async function controlTask(action) {
  const task = currentTask()
  if (!task || !tasksReady || taskBusy || !task.availableActions.includes(action)) return
  taskBusy = true
  taskRevision++
  $('stop-confirm').hidden = true
  message('task-feedback', '正在提交任务操作…')
  renderTaskDetail()
  try {
    await requestTaskAction(send, action, task.id)
    if (selectedTaskId === task.id) {
      if (action === 'stop') invalidatePreview()
      message('task-feedback', '操作已提交。')
    }
  } catch (error) {
    if (selectedTaskId === task.id) message('task-feedback', errorText(error, '无法执行任务操作'), true)
  } finally {
    taskRevision++
    tasksReady = false
    taskBusy = false
    renderTaskDetail()
    void refresh()
  }
}

async function capturePreview() {
  const task = currentTask()
  if ($('preview-button').disabled || !task) return
  invalidatePreview()
  const revision = previewRevision
  previewBusy = true
  message('preview-status', '正在获取页面截图…')
  renderTaskDetail()
  try {
    const image = await requestPreview(send, task.id, selectedTabId)
    if (revision !== previewRevision || document.hidden) return
    $('preview-image').src = image
    writeText($('preview-caption'), `截取于 ${formatTime(Date.now())}`)
    $('preview-figure').hidden = false
    message('preview-status', '页面截图已更新。')
  } catch (error) {
    if (revision === previewRevision) message('preview-status', errorText(error, '无法获取任务预览'), true)
  } finally {
    if (revision === previewRevision) {
      previewBusy = false
      renderTaskDetail()
    }
  }
}

function stopPolling() {
  clearInterval(refreshTimer)
  refreshTimer = undefined
  invalidatePreview()
  renderTaskDetail()
}

function startPolling() {
  if (document.hidden || refreshTimer !== undefined) return
  refreshTimer = setInterval(() => { if (!refreshPending) void refresh() }, REFRESH_INTERVAL)
  void refresh()
}

$('refresh').addEventListener('click', () => void refresh())
$('toggle-relay').addEventListener('click', () => void changeRelay())
$('open-settings').addEventListener('click', () => {
  void chrome.runtime.openOptionsPage().catch((error) => {
    message('notice', `无法打开设置：${errorText(error, '后台未响应')}`, true)
  })
})
$('task-tab').addEventListener('change', (event) => {
  selectedTabId = event.target.value ? Number(event.target.value) : undefined
  invalidatePreview()
  renderTaskDetail()
})
$('task-actions').addEventListener('click', (event) => {
  const action = event.target.closest('button')?.dataset.action
  if (!action) return
  if (action === 'stop') {
    $('stop-confirm').hidden = false
    $('cancel-stop').focus()
    return
  }
  void controlTask(action)
})
$('cancel-stop').addEventListener('click', () => {
  $('stop-confirm').hidden = true
  $('task-actions').querySelector('[data-action="stop"]').focus()
})
$('confirm-stop').addEventListener('click', () => void controlTask('stop'))
$('preview-button').addEventListener('click', () => void capturePreview())
$('preview-image').addEventListener('error', () => {
  if ($('preview-figure').hidden) return
  invalidatePreview()
  message('preview-status', '无法显示预览图片。', true)
  renderTaskDetail()
})
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'relayTaskUiChanged') void refresh()
})
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ('relayEnabled' in changes || '_relayState' in changes)) void refresh()
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPolling()
  else startPolling()
})
window.addEventListener('pagehide', stopPolling)
window.addEventListener('pageshow', startPolling)
startPolling()
