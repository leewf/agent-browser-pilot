function inRange(value, minimum, maximum, fallback) {
  return Number.isFinite(value) ? Math.max(minimum, Math.min(maximum, Math.trunc(value))) : fallback
}

export function createScreencast({ tasks, tabManager, send, chromeApi = chrome }) {
  const previews = new Map()
  const pendingStops = new Map()
  const command = (tabId, method, params) => chromeApi.debugger.sendCommand({ tabId }, method, params)

  function stop(tabId, id) {
    const preview = previews.get(tabId)
    if (!preview || (id && preview.id !== id)) {
      return Promise.resolve({ success: true, stopped: false })
    }
    previews.delete(tabId)
    clearTimeout(preview.timer)
    const stopping = preview.started.catch(() => {}).then(() => command(tabId, 'Page.stopScreencast'))
      .then(() => ({ success: true, stopped: true }), () => ({ success: true, stopped: true, detached: true }))
      .finally(() => {
        if (pendingStops.get(tabId) === stopping) pendingStops.delete(tabId)
      })
    pendingStops.set(tabId, stopping)
    return stopping
  }

  async function start(tabId, params, context, sessionId) {
    const id = params.previewId
    if (typeof id !== 'string' || !id || id.length > 128) throw new Error('INVALID_PREVIEW_ID')
    if (pendingStops.has(tabId)) await pendingStops.get(tabId)
    if (previews.has(tabId)) throw new Error('PREVIEW_ALREADY_RUNNING')
    const tab = await chromeApi.tabs.get(tabId)
    tasks.assertAccess({ ...context, tabId, url: tab.url })
    if (!tab.url?.startsWith('https://') || previews.has(tabId) || pendingStops.has(tabId)) throw new Error('PREVIEW_UNAVAILABLE')
    const ttl = inRange(params.ttlMs, 1_000, 120_000, 30_000)
    const interval = 1_000 / inRange(params.maxFps, 1, 10, 4)
    const preview = { id, context, sessionId, url: tab.url, interval, lastFrame: -Infinity }
    previews.set(tabId, preview)
    preview.started = Promise.resolve().then(() => command(tabId, 'Page.startScreencast', {
      format: params.format === 'png' ? 'png' : 'jpeg',
      quality: inRange(params.quality, 1, 100, 65),
      maxWidth: inRange(params.maxWidth, 32, 1920, 960),
      maxHeight: inRange(params.maxHeight, 32, 1080, 600),
      everyNthFrame: inRange(params.everyNthFrame, 1, 60, 1),
    }))
    preview.timer = setTimeout(() => void stop(tabId, id), ttl)
    try {
      await preview.started
      if (previews.get(tabId) !== preview) throw new Error('PREVIEW_CANCELLED')
      const entry = tabManager.get(tabId)
      return { previewId: id, tabId, targetId: entry?.targetId, sessionId: entry?.sessionId || sessionId, epoch: context.epoch }
    } catch (error) {
      await stop(tabId, id)
      throw error
    }
  }

  function frame(source, params) {
    const { tabId } = source
    const preview = previews.get(tabId)
    if (!preview) return false
    void command(tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
    if (performance.now() - preview.lastFrame < preview.interval || typeof params.data !== 'string') return true
    const url = tabManager.get(tabId)?.url || preview.url
    try {
      if (!url.startsWith('https://')) throw new Error('PREVIEW_ORIGIN_CHANGED')
      tasks.assertAccess({ ...preview.context, tabId, url })
    } catch {
      void stop(tabId, preview.id)
      return true
    }
    preview.lastFrame = performance.now()
    const tab = tabManager.get(tabId)
    send({ method: 'forwardCDPEvent', params: {
      method: 'Page.screencastFrame', params, sessionId: tab?.sessionId || preview.sessionId,
      targetId: tab?.targetId, tabId, url, taskId: preview.context.taskId,
      epoch: preview.context.epoch, previewId: preview.id,
    } })
    return true
  }

  function stopLease(tabId, id, taskId) {
    if (typeof id !== 'string' || !id || typeof taskId !== 'string' || !taskId) throw new Error('INVALID_PREVIEW_LEASE')
    const preview = previews.get(tabId)
    if (preview?.id !== id || preview?.context.taskId !== taskId) return { success: true, stopped: false }
    return stop(tabId, id)
  }

  function stopAll() {
    return Promise.allSettled(Array.from(previews.keys(), tabId => stop(tabId)))
  }

  return { start, stop, stopLease, frame, stopAll }
}
