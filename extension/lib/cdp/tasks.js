const STORAGE_KEY = 'pilot_taskRegistry'

function taskError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

function isTaskId(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function isTabId(value) {
  return Number.isSafeInteger(value) && value > 0
}

function getOrigin(url) {
  if (url === 'about:blank') return url
  if (typeof url !== 'string') return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : null
  } catch {
    return null
  }
}

export function createTaskRegistry({ storage } = {}) {
  const tasks = new Map()
  const bindings = new Map()
  const closing = new Set()
  let epoch = 0
  let pendingWrite = Promise.resolve()

  function getTab(tabId) {
    const record = bindings.get(tabId)
    return record ? { ...record } : null
  }

  function ownerOf(tabId) {
    return bindings.get(tabId)?.taskId ?? null
  }

  function taskView(task) {
    const { taskId, title } = task
    return { taskId, ...(title === undefined ? {} : { title }), tabIds: [...task.tabIds], tabs: [...task.tabIds].map(getTab) }
  }

  function list() {
    return [...tasks.values()].map(taskView)
  }

  function save() {
    if (!storage) return
    const snapshot = { epoch, tasks: list() }
    const write = () => storage.set({ [STORAGE_KEY]: snapshot })
    pendingWrite = pendingWrite.then(write, write)
    void pendingWrite.catch((err) => console.warn('[pilot-tasks] 保存任务失败:', err))
  }

  const ready = storage ? restore() : Promise.resolve()

  async function restore() {
    const stored = await storage.get(STORAGE_KEY)
    const snapshot = stored?.[STORAGE_KEY]
    if (!Array.isArray(snapshot?.tasks)) return
    if (Number.isSafeInteger(snapshot.epoch) && snapshot.epoch >= 0) epoch = snapshot.epoch
    let changed = false
    for (const item of snapshot.tasks) {
      if (!isTaskId(item?.taskId) || tasks.has(item.taskId)) continue
      const task = { taskId: item.taskId, title: titleOf(item.title), tabIds: new Set() }
      tasks.set(task.taskId, task)
      if (!Array.isArray(item.tabs)) continue
      for (const tab of item.tabs) {
        if (!isTabId(tab?.tabId) || bindings.has(tab.tabId) || getOrigin(tab.origin) !== tab.origin || !tab.origin) continue
        bindings.set(tab.tabId, {
          taskId: task.taskId, tabId: tab.tabId, epoch: ++epoch,
          origin: tab.origin, paused: true, createdByTask: tab.createdByTask === true,
        })
        task.tabIds.add(tab.tabId)
        changed = true
      }
    }
    if (changed) save()
  }

  function titleOf(title) {
    return typeof title === 'string' && title.trim() ? title.trim() : undefined
  }

  function requireTask(taskId) {
    if (!isTaskId(taskId)) throw taskError('TASK_INVALID_ID', 'taskId 必须是非空字符串')
    const task = tasks.get(taskId)
    if (!task) throw taskError('TASK_NOT_FOUND', `任务 ${taskId} 尚未注册`)
    return task
  }

  function register({ taskId, title } = {}) {
    if (!isTaskId(taskId)) throw taskError('TASK_INVALID_ID', 'taskId 必须是非空字符串')
    const existing = tasks.get(taskId)
    if (existing) return taskView(existing)
    const task = { taskId, title: titleOf(title), tabIds: new Set() }
    tasks.set(taskId, task)
    save()
    return taskView(task)
  }

  function assertAccess({ taskId, tabId, epoch: expectedEpoch, url, navigateUrl } = {}) {
    if (taskId !== undefined) requireTask(taskId)
    const record = bindings.get(tabId)
    if (!record && taskId === undefined) return null
    if (record?.taskId !== taskId || !record) {
      throw taskError('TASK_TAB_CONFLICT', `标签 ${tabId} 无权用于当前任务`)
    }
    if (record.paused) throw taskError('TASK_PAUSED', `标签 ${tabId} 已暂停自动化`)
    if (record.epoch !== expectedEpoch) throw taskError('TASK_EPOCH_MISMATCH', `标签 ${tabId} 的 epoch 已变化`)
    if ((url !== undefined && getOrigin(url) !== record.origin) ||
        (navigateUrl !== undefined && getOrigin(navigateUrl) !== record.origin)) {
      throw taskError('TASK_CROSS_ORIGIN', `标签 ${tabId} 的请求超出任务绑定的来源`)
    }
    return getTab(tabId)
  }

  function bind({ taskId, tabId, url, epoch: expectedEpoch, createdByTask = false } = {}) {
    const task = requireTask(taskId)
    if (!isTabId(tabId)) throw taskError('TASK_INVALID_TAB', 'tabId 必须是正整数')
    if (closing.has(tabId)) throw taskError('TASK_TAB_CONFLICT', `标签 ${tabId} 正在关闭`)
    if (bindings.has(tabId)) return assertAccess({ taskId, tabId, epoch: expectedEpoch, url })
    const origin = getOrigin(url)
    if (!origin) throw taskError('TASK_CROSS_ORIGIN', `标签 ${tabId} 的 URL 缺少受支持的来源`)
    const record = { taskId, tabId, epoch: ++epoch, origin, paused: false, createdByTask: createdByTask === true }
    bindings.set(tabId, record)
    task.tabIds.add(tabId)
    save()
    return getTab(tabId)
  }

  function removeTab(tabId) {
    const record = getTab(tabId)
    if (!record) return null
    bindings.delete(tabId)
    tasks.get(record.taskId)?.tabIds.delete(tabId)
    save()
    return record
  }

  function release({ taskId, tabId } = {}) {
    const task = requireTask(taskId)
    if (tabId !== undefined && ownerOf(tabId) !== taskId) {
      throw taskError('TASK_TAB_CONFLICT', `标签 ${tabId} 无权用于当前任务`)
    }
    const tabIds = tabId === undefined ? [...task.tabIds] : [tabId]
    for (const id of tabIds) {
      if (closing.has(id)) throw taskError('TASK_TAB_CONFLICT', `标签 ${id} 正在关闭`)
    }
    for (const id of tabIds) {
      bindings.delete(id)
      task.tabIds.delete(id)
    }
    if (tabId === undefined) tasks.delete(taskId)
    save()
    return { taskId, tabIds }
  }

  function takeOver(tabId) {
    const record = bindings.get(tabId)
    if (!record || record.paused) return getTab(tabId)
    record.paused = true
    record.epoch = ++epoch
    save()
    return getTab(tabId)
  }

  function resume(tabId, url) {
    const record = bindings.get(tabId)
    if (!record) return null
    const origin = getOrigin(url)
    if (!origin) throw taskError('TASK_CROSS_ORIGIN', `标签 ${tabId} 的 URL 缺少受支持的来源`)
    record.paused = false
    record.origin = origin
    record.epoch = ++epoch
    save()
    return getTab(tabId)
  }

  function observeUrl(tabId, url) {
    const record = bindings.get(tabId)
    if (record && getOrigin(url) !== record.origin) return takeOver(tabId)
    return getTab(tabId)
  }

  function pauseAll() {
    const changed = []
    for (const record of bindings.values()) {
      if (record.paused) continue
      record.paused = true
      record.epoch = ++epoch
      changed.push({ ...record })
    }
    if (changed.length) save()
    return changed
  }

  function clear() {
    tasks.clear()
    bindings.clear()
    save()
    return pendingWrite
  }

  function beginClose(tabId) {
    if (closing.has(tabId)) throw taskError('TASK_TAB_CONFLICT', `标签 ${tabId} 正在关闭`)
    closing.add(tabId)
    return () => closing.delete(tabId)
  }

  return {
    ready, flush: () => pendingWrite, register, list, bind, release, getTab, ownerOf,
    requireTask: (taskId) => taskView(requireTask(taskId)), assertAccess, takeOver,
    resume, observeUrl, pauseAll, removeTab, clear, beginClose,
  }
}
