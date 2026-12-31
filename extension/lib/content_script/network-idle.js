/**
 * Extension.waitForNetworkIdle — Track in-flight HTTP requests per tab and
 * resolve once network activity stays idle for `idleMs`.
 */

import { sendDebuggerCommand } from './helpers.js'

const IGNORED_TYPES = new Set(['WebSocket', 'EventSource'])
const STALE_REQUEST_MS = 30_000

const _netState = new Map()

function getOrCreateState(tabId) {
  let state = _netState.get(tabId)
  if (!state) {
    state = { inflight: new Map(), waiters: new Set(), enabled: false }
    _netState.set(tabId, state)
  }
  return state
}

function pruneStale(state) {
  const cutoff = Date.now() - STALE_REQUEST_MS
  for (const [reqId, ts] of state.inflight) {
    if (ts < cutoff) state.inflight.delete(reqId)
  }
}

function notifyWaiters(state) {
  for (const fn of state.waiters) fn()
}

/**
 * Called by lib/cdp/events/index.js only for Network lifecycle events.
 * Fast O(1) return when waitForNetworkIdle has not been activated on the tab.
 */
export function trackNetworkEvent(tabId, method, params) {
  const state = _netState.get(tabId)
  if (!state) return

  const reqId = params?.requestId
  if (!reqId) return

  if (method === 'Network.requestWillBeSent') {
    const url = params?.request?.url || ''
    if (IGNORED_TYPES.has(params?.type) || url.startsWith('data:') || url.startsWith('blob:')) return
    state.inflight.set(reqId, Date.now())
    notifyWaiters(state)
  } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
    state.inflight.delete(reqId)
    notifyWaiters(state)
  }
}

export function cleanupNetworkTab(tabId) {
  const state = _netState.get(tabId)
  if (state) {
    for (const fn of state.waiters) fn(true)
    state.waiters.clear()
    state.inflight.clear()
  }
  _netState.delete(tabId)
}

export function cleanupAllNetworkTabs() {
  for (const tabId of [..._netState.keys()]) cleanupNetworkTab(tabId)
}

export async function extWaitForNetworkIdle(tabId, params = {}) {
  const idleMs = Math.min(10000, Math.max(50, Number(params.idleMs) || 500))
  const timeoutMs = Math.min(60000, Math.max(200, Number(params.timeoutMs) || 15000))
  const maxInflight = Math.max(0, Number(params.maxInflight) || 0)

  const state = getOrCreateState(tabId)
  if (!state.enabled) {
    await sendDebuggerCommand(tabId, 'Network.enable')
    state.enabled = true
  }

  const start = performance.now()
  return new Promise((resolve) => {
    let settled = false
    let idleTimer = null
    let timeoutTimer = null

    function finish(payload) {
      if (settled) return
      settled = true
      if (idleTimer) clearTimeout(idleTimer)
      if (timeoutTimer) clearTimeout(timeoutTimer)
      state.waiters.delete(onChange)
      resolve({ ...payload, elapsedMs: Math.round(performance.now() - start) })
    }

    function onChange(aborted = false) {
      if (aborted) {
        finish({ idle: false, aborted: true, inflight: state.inflight.size })
        return
      }
      pruneStale(state)
      if (state.inflight.size <= maxInflight) {
        if (!idleTimer) {
          idleTimer = setTimeout(() => {
            pruneStale(state)
            if (state.inflight.size <= maxInflight) {
              finish({ idle: true, inflight: state.inflight.size })
            } else {
              idleTimer = null
            }
          }, idleMs)
        }
      } else if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
    }

    state.waiters.add(onChange)
    timeoutTimer = setTimeout(() => {
      pruneStale(state)
      finish({ idle: false, timedOut: true, inflight: state.inflight.size })
    }, timeoutMs)

    onChange()
  })
}
