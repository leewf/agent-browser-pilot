/**
 * CDP event interceptor — routes debugger events to domain-specific handlers
 * before they are forwarded to the relay.
 *
 * Architecture:
 *   chrome.debugger.onEvent → TabManager.onDebuggerEvent → interceptEvent()
 *     → domain handler (side effects: auto-accept, auto-continue, auto-resume, child session tracking)
 *     → forward to relay (unless handler returns { suppress: true })
 *
 * Only handlers with real side effects are registered here; all other CDP events
 * are transparently forwarded by TabManager.onDebuggerEvent without extra logging overhead.
 *
 * @module lib/cdp/events
 */

import { handleDialogEvent } from './dialog.js'
import { handleTargetEvent } from './target.js'
import { handleSecurityEvent } from './security.js'
import { handleDebuggerDomainEvent } from './debugger-domain.js'
import { trackNetworkEvent } from '../../content_script/network-idle.js'

/**
 * @typedef {Object} EventContext
 * @property {Map<string, number>} childSession  — child sessionId → parent tabId
 * @property {Map<number, Set<string>>} childSets — parent tabId → child sessionIds
 * @property {{ info: Function, warn: Function, debug: Function, error: Function }} log
 */

const _handlers = new Map([
  // ── Page dialog (auto-accept to prevent page stalls) ──
  ['Page.javascriptDialogOpening', handleDialogEvent],
  ['Page.javascriptDialogClosed', handleDialogEvent],

  // ── Target child-session tracking ──
  ['Target.attachedToTarget', handleTargetEvent],
  ['Target.detachedFromTarget', handleTargetEvent],

  // ── Security cert errors (auto-continue) ──
  ['Security.certificateError', handleSecurityEvent],

  // ── Debugger pauses (auto-resume to prevent page freeze) ──
  ['Debugger.paused', handleDebuggerDomainEvent],

  // ── Network lifecycle (waitForNetworkIdle tracking; O(1) no-op when inactive) ──
  ['Network.requestWillBeSent', (method, tabId, params) => trackNetworkEvent(tabId, method, params)],
  ['Network.loadingFinished', (method, tabId, params) => trackNetworkEvent(tabId, method, params)],
  ['Network.loadingFailed', (method, tabId, params) => trackNetworkEvent(tabId, method, params)],
])

/**
 * Process a CDP debugger event through registered handlers.
 *
 * @param {string} method  — CDP event method (e.g. 'Page.javascriptDialogOpening')
 * @param {number} tabId
 * @param {object} params  — CDP event params
 * @param {EventContext} ctx
 * @returns {{ suppress?: boolean }} — if suppress is true, caller should not forward to relay
 */
export function interceptEvent(method, tabId, params, ctx) {
  const handler = _handlers.get(method)
  if (!handler) return {}
  try {
    return handler(method, tabId, params, ctx) || {}
  } catch (err) {
    ctx.log?.error?.(`event handler threw for ${method} on tab ${tabId}:`, err)
    return {}
  }
}
