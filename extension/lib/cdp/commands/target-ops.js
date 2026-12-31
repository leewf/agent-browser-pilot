import { TARGET_CREATE_DELAY, DEFAULT_MAX_RETAINED_TABS, MAX_CONTROLLED_TABS } from './utils.js'

function parseUrl(url) {
  try { return new URL(url) } catch { return null }
}

function matchesUrl(candidate, requested, policy, taskScoped) {
  const actual = parseUrl(candidate)
  if (!actual) return false
  if (policy === 'exact') return actual.href === requested.href
  if (!requested.hostname || actual.hostname !== requested.hostname) return false
  return !taskScoped || actual.origin === requested.origin
}

function getReusePolicy(params) {
  const policy = params?.reusePolicy ?? (params?.reuseTab === false ? 'never' : 'exact')
  if (!['exact', 'hostname', 'never'].includes(policy)) {
    throw new Error(`Invalid reusePolicy: ${String(policy)}`)
  }
  return policy
}

function effectiveTabUrl(tab) {
  if (!tab) return undefined
  return (tab.url && tab.url !== 'about:blank') ? tab.url : (tab.pendingUrl || tab.url)
}

export function createTargetOps(mgr, tasks) {
  let createQueue = Promise.resolve()

  function checkAccess(context, tabId, tab) {
    context.signal?.throwIfAborted()
    return tasks?.assertAccess({ taskId: context.taskId, tabId, epoch: context.epoch, url: effectiveTabUrl(tab) })
  }

  function canReuse(tabId, taskId) {
    if (mgr.isCancelled(tabId)) return false
    const binding = tasks?.getTab(tabId)
    return !binding || binding.taskId === taskId
  }

  async function tryReuse(url, policy, context) {
    const requested = parseUrl(url)
    if (!requested || !['http:', 'https:', 'about:'].includes(requested.protocol)) return null
    const taskScoped = context.taskId !== undefined
    const existing = (await chrome.tabs.query({}))
      .filter((tab) => tab.id > 0 && canReuse(tab.id, context.taskId) && !tab.pendingUrl &&
        matchesUrl(tab.url, requested, policy, taskScoped))
      .sort((a, b) => {
        if (taskScoped) {
          const aOwned = tasks.ownerOf(a.id) === context.taskId
          const bOwned = tasks.ownerOf(b.id) === context.taskId
          if (aOwned !== bOwned) return bOwned ? 1 : -1
        }
        return mgr.getLastOperationTime(b.id) - mgr.getLastOperationTime(a.id)
      })

    context.signal?.throwIfAborted()
    for (const tab of existing) {
      context.signal?.throwIfAborted()
      if (!mgr.isControlled(tab.id) || !canReuse(tab.id, context.taskId)) continue
      const wasBound = tasks?.ownerOf(tab.id) != null
      const binding = taskScoped
        ? tasks.bind({ taskId: context.taskId, tabId: tab.id, url: tab.url, epoch: context.epoch })
        : null
      let successfulReuse = false
      try {
        const attached = await mgr.attach(tab.id)
        if (!attached) continue
        const live = await chrome.tabs.get(tab.id).catch(() => null)
        if (!live || live.pendingUrl || !matchesUrl(live.url, requested, policy, taskScoped)) continue
        checkAccess({ ...context, epoch: binding?.epoch }, tab.id, live)
        successfulReuse = true
        return {
          tabId: tab.id, targetId: attached.targetId, sessionId: attached.sessionId,
          reused: true, allowed: mgr.isAllowed(tab.id), ...binding,
        }
      } finally {
        if (binding && !wasBound) {
          const current = tasks.getTab(tab.id)
          // 已成功复用时保留绑定，失败时由下方标记避免释放已被接管的绑定。
          if (current?.epoch === binding.epoch && !successfulReuse) tasks.removeTab(tab.id)
        }
      }
    }

    const needsPermission = existing.find(({ id }) => !mgr.isControlled(id) && canReuse(id, context.taskId))
    if (needsPermission) {
      const { id, title, url: tabUrl } = needsPermission
      mgr.discover?.(id, tabUrl, title)
      await mgr.requestAuthNotification(id)
      throw new Error(`REQUIRES_AUTH: tab ${id} not allowed; title=${title || ''}; url=${tabUrl || ''}`)
    }
    return null
  }

  async function removeControlledTab(tabId, context) {
    const unlock = tasks?.beginClose(tabId)
    try {
      const tab = await chrome.tabs.get(tabId)
      if (!tab || !mgr.isControlled(tabId)) throw new Error(`Cannot close uncontrolled tab ${tabId}`)
      if (mgr.isCancelled(tabId)) throw new Error(`Tab ${tabId} was taken over by the user`)
      if (tab.pendingUrl) checkAccess(context, tabId, { url: tab.pendingUrl })
      checkAccess(context, tabId, tab)
      if (mgr.isRetained(tabId)) return { success: true, skipped: true, reason: 'Tab is retained — close skipped.' }
      await chrome.tabs.remove(tabId)
      mgr.deleteAgent(tabId)
      if (mgr.isAllowed(tabId)) mgr.revokeTab(tabId)
      // tabs.onRemoved 使用任务摘要发送关闭事件，再移除绑定。
      return { success: true }
    } finally {
      unlock?.()
    }
  }

  async function createTarget(params, context) {
    context.signal?.throwIfAborted()
    const url = typeof params?.url === 'string' ? params.url : 'about:blank'
    const createInWindow = params?.createInWindow === true || params?.type === 'window'
    const retain = params?.retain === true
    const maxRetained = typeof params?.maxRetainedTabs === 'number' ? params.maxRetainedTabs : DEFAULT_MAX_RETAINED_TABS

    await mgr.loadPermissions?.()
    if (mgr.size === 0 && typeof mgr.discoverAll === 'function') {
      await mgr.discoverAll(() => true)
    }
    const policy = getReusePolicy(params)
    const taskScoped = context.taskId !== undefined
    if (taskScoped) {
      tasks.requireTask(context.taskId)
      const parsed = parseUrl(url)
      if (url !== 'about:blank' && !['http:', 'https:'].includes(parsed?.protocol)) {
        throw new Error('TASK_CROSS_ORIGIN: task targets require HTTP, HTTPS or about:blank')
      }
    }

    if (!createInWindow && policy !== 'never') {
      const reused = await tryReuse(url, policy, context)
      if (reused) return reused
    }
    if (retain && mgr.retainedTabCount >= maxRetained) {
      throw new Error(`Cannot retain: already at max (${maxRetained}). Close retained tabs or set retain=false.`)
    }

    if (!createInWindow && mgr.countControlledTabs() >= MAX_CONTROLLED_TABS) {
      const evict = [...mgr.agentTabs.keys()]
        .filter((id) => !mgr.isAllowed(id) && !mgr.isCancelled(id) && !mgr.isRetained(id) && tasks?.ownerOf(id) == null)
        .sort((a, b) => mgr.getLastOperationTime(a) - mgr.getLastOperationTime(b))[0]
      if (evict === undefined) throw new Error(`Controlled tab limit reached (${MAX_CONTROLLED_TABS})`)
      await removeControlledTab(evict, { signal: context.signal })
    }

    context.signal?.throwIfAborted()
    const tab = createInWindow
      ? (await chrome.windows.create({ url, focused: false })).tabs?.[0]
      : await chrome.tabs.create({ url, active: false })
    if (!tab?.id) throw new Error('Failed to create tab')
    let binding
    try {
      context.signal?.throwIfAborted()
      if (taskScoped) binding = tasks.bind({ taskId: context.taskId, tabId: tab.id, url, createdByTask: true })
      mgr.markAgent(tab.id, retain)
      if (!createInWindow) await mgr.addToAgentGroup(tab.id)
      await new Promise((resolve) => setTimeout(resolve, TARGET_CREATE_DELAY))
      context.signal?.throwIfAborted()
      const attached = await mgr.attach(tab.id)
      if (!attached) throw new Error('Failed to attach debugger to new tab')
      const live = await chrome.tabs.get(tab.id)
      context.signal?.throwIfAborted()
      if (taskScoped) {
        const current = tasks.getTab(tab.id)
        if (current?.taskId !== context.taskId) throw new Error('TASK_TAB_CONFLICT: task target binding was released')
        // Chromium 在首次提交导航前可能报告 about:blank，仍以实际待加载 URL 检查来源。
        binding = tasks.observeUrl(tab.id, live.pendingUrl || live.url)
      } else {
        checkAccess(context, tab.id, live)
      }
      return { tabId: tab.id, targetId: attached.targetId, sessionId: attached.sessionId, retained: retain, ...binding }
    } catch (err) {
      const current = tasks?.getTab(tab.id)
      if ((!current && !binding) || (current && !current.paused && current.epoch === binding?.epoch)) {
        let unlock
        try {
          unlock = tasks?.beginClose(tab.id)
          await chrome.tabs.remove(tab.id)
          mgr.deleteAgent(tab.id)
          tasks?.removeTab(tab.id)
        } catch (cleanupError) {
          console.warn('[pilot-targets] 清理创建失败的标签失败:', tab.id, cleanupError)
        } finally {
          unlock?.()
        }
      }
      throw err
    }
  }

  function cdpCreateTarget(params, context = {}) {
    const pending = createQueue.then(() => createTarget(params, context))
    createQueue = pending.catch(() => {})
    return pending
  }

  async function cdpCloseTarget(params, fallbackTabId, context = {}) {
    const target = typeof params?.targetId === 'string' ? params.targetId : ''
    const toClose = target ? mgr.getByTargetId(target) : fallbackTabId
    if (!toClose) {
      return {
        success: false,
        error: target
          ? `Tab with targetId "${target}" not found. It may have already been closed or detached.`
          : 'No target specified and no fallback tab available.',
      }
    }
    try {
      return await removeControlledTab(toClose, context)
    } catch (err) {
      return { success: false, error: `Failed to remove tab ${toClose}: ${err?.message || err}` }
    }
  }

  async function cdpCloseAllAgentTabs(context = {}) {
    if (context.taskId !== undefined) tasks.requireTask(context.taskId)
    let retained = 0
    const pending = []
    for (const id of mgr.agentTabs.keys()) {
      const binding = tasks?.getTab(id)
      if (binding?.taskId !== context.taskId || binding?.paused || mgr.isCancelled(id)) continue
      if (mgr.isRetained(id)) { retained++; continue }
      pending.push(removeControlledTab(id, { ...context, epoch: context.epochs?.[id] ?? context.epoch }))
    }
    const results = await Promise.allSettled(pending)
    const closed = results.filter((r) => r.status === 'fulfilled' && !r.value.skipped).length
    const failed = results.length - closed
    return { success: failed === 0, closed, retained, ...(failed ? { failed } : {}) }
  }

  async function cdpActivateTarget(params, fallbackTabId, context = {}) {
    const target = typeof params?.targetId === 'string' ? params.targetId : ''
    const toActivate = target ? mgr.getByTargetId(target) : fallbackTabId
    if (!toActivate) return {}
    const tab = await chrome.tabs.get(toActivate).catch(() => null)
    if (!tab) return {}
    checkAccess(context, toActivate, tab)
    if (tab.pendingUrl) checkAccess(context, toActivate, { url: tab.pendingUrl })
    if (tab.windowId) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {})
    }
    const latestTab = await chrome.tabs.get(toActivate).catch(() => tab)
    checkAccess(context, toActivate, latestTab)
    await chrome.tabs.update(toActivate, { active: true }).catch(() => {})
    return {}
  }

  return { cdpCreateTarget, cdpCloseTarget, cdpCloseAllAgentTabs, cdpActivateTarget }
}
