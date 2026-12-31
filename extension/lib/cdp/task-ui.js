export function createTaskUi({ tasks, manager, notify, release, cancel, connected, onPauseHud, onResumeHud }) {
  const traces = new Map()
  const takeovers = new Set()

  function log(taskId, message) {
    if (!taskId) return
    if (!traces.has(taskId) && traces.size >= 128) traces.delete(traces.keys().next().value)
    const trace = traces.get(taskId) || []
    trace.push({ at: Date.now(), message })
    if (trace.length > 20) trace.shift()
    traces.set(taskId, trace)
  }

  function forgetTab(tabId) {
    takeovers.delete(tabId)
  }

  function list() {
    return tasks.list().map(task => {
      const tabs = task.tabs.map(tab => {
        const chromeTab = manager.get(tab.tabId)
        return { ...tab, title: chromeTab?.title, url: chromeTab?.url }
      })
      const trace = traces.get(task.taskId) || []
      const primary = tabs[0]
      const allPaused = tabs.length > 0 && tabs.every(tab => tab.paused)
      const actions = ['stop']
      if (tabs.some(tab => !tab.paused)) actions.push('pause', 'takeover')
      if (tabs.some(tab => tab.paused)) actions.push('resume')
      if (connected() && tabs.some(tab => !tab.paused && tab.url?.startsWith('https://'))) actions.push('preview')
      return {
        id: task.taskId, title: task.title || task.taskId, tabs, trace,
        status: allPaused ? (tabs.some(tab => takeovers.has(tab.tabId)) ? 'taken_over' : 'paused') : 'running',
        availableActions: actions, tabId: primary?.tabId, tabTitle: primary?.title, tabUrl: primary?.url,
        lastAction: trace.at(-1)?.message, updatedAt: trace.at(-1)?.at,
      }
    })
  }

  async function handle({ action, taskId, tabId }) {
    await tasks.ready
    if (action === 'list') return { ok: true, tasks: list() }
    const task = tasks.list().find(item => item.taskId === taskId)
    if (!task) throw new Error('该任务已结束或不存在')
    const tabs = tabId == null ? task.tabs : task.tabs.filter(tab => tab.tabId === tabId)
    if (tabId != null && tabs.length === 0) throw new Error('标签不属于该任务')
    if (action === 'stop') {
      await release(tasks.release({ taskId }))
      traces.delete(taskId)
      return { ok: true }
    }
    if (action === 'preview') {
      const tab = tabs[0]
      if (!tab || !connected()) throw new Error('中继或预览标签不可用')
      const current = await chrome.tabs.get(tab.tabId)
      tasks.assertAccess({ ...tab, url: current.url })
      if (!current.url?.startsWith('https://')) throw new Error('预览仅适用于 HTTPS 页面')
      if (!(await manager.ensureAttached(tab.tabId))) throw new Error('无法附加预览标签')
      tasks.assertAccess({ ...tab, url: (await chrome.tabs.get(tab.tabId)).url })
      const { data } = await chrome.debugger.sendCommand({ tabId: tab.tabId }, 'Page.captureScreenshot', {
        format: 'jpeg', quality: 55, captureBeyondViewport: false,
      })
      tasks.assertAccess({ ...tab, url: (await chrome.tabs.get(tab.tabId)).url })
      return { ok: true, dataUrl: `data:image/jpeg;base64,${data}` }
    }
    if (action === 'takeover' || action === 'pause') {
      for (const tab of tabs) {
        const state = tasks.takeOver(tab.tabId)
        if (action === 'takeover') takeovers.add(tab.tabId)
        else forgetTab(tab.tabId)
        cancel(tab.tabId)
        onPauseHud?.(tab.tabId)
        notify('Relay.taskPaused', state || tab)
      }
      log(taskId, action === 'takeover' ? '用户已接管' : '用户已暂停')
      if (action === 'takeover' && tabs[0]) {
        const focused = await chrome.tabs.update(tabs[0].tabId, { active: true }).catch(() => null)
        if (focused?.windowId != null) await chrome.windows.update(focused.windowId, { focused: true }).catch(() => {})
      }
      return { ok: true }
    }
    if (action === 'resume') {
      for (const tab of tabs) {
        if (!tab.paused) continue
        const { url } = await chrome.tabs.get(tab.tabId)
        const state = tasks.resume(tab.tabId, url)
        forgetTab(tab.tabId)
        onResumeHud?.(tab.tabId)
        notify('Relay.taskResumed', state || tab)
      }
      log(taskId, '用户已继续任务')
      return { ok: true }
    }
    throw new Error('未知任务操作')
  }

  return { handle, log, forgetTab }
}
