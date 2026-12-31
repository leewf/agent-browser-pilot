/**
 * Shared utilities for content_script and CDP-backed Extension.* commands.
 */

import { CDP_COMMAND_TIMEOUT, withTimeout } from '../cdp/commands/utils.js'
import { pushHudCursor } from './hud-bridge.js'

export function unwrapScriptResult(results, label) {
  const first = results?.[0]
  if (!first) throw new Error(`${label}: no injection result (page may be restricted)`)
  if (first.error) throw new Error(`${label}: ${typeof first.error === 'string' ? first.error : JSON.stringify(first.error)}`)
  return first.result
}

/**
 * Send a CDP command via chrome.debugger with timeout and unified attach error context.
 */
export async function sendDebuggerCommand(tabId, method, params, opts = {}) {
  const { timeoutMs = CDP_COMMAND_TIMEOUT, sessionId, label = method } = opts
  const debuggee = sessionId ? { tabId, sessionId } : { tabId }
  try {
    return await withTimeout(
      chrome.debugger.sendCommand(debuggee, method, params),
      timeoutMs,
      label,
    )
  } catch (err) {
    const msg = err?.message || String(err)
    if (msg.includes('attach') || msg.includes('debugger') || msg.includes('Another debugger')) {
      throw new Error(`Tab ${tabId} is not attached to debugger. Ensure ensureAttached was called first. Original: ${msg}`)
    }
    throw err
  }
}

/**
 * Build chrome.scripting.executeScript target supporting optional frameId.
 */
export function resolveScriptTarget(tabId, frameId) {
  return typeof frameId === 'number' && Number.isInteger(frameId)
    ? { tabId, frameIds: [frameId] }
    : { tabId }
}

/**
 * Dispatch native trusted CDP mouse click(s) at viewport coordinates.
 */
export async function dispatchNativeMouseClick(tabId, x, y, clickType = 'single_left') {
  const normalized = String(clickType || 'single_left').toLowerCase()
  const button = normalized.includes('right') ? 'right' : 'left'
  const clicks = normalized === 'double_left' ? 2 : normalized === 'triple_left' ? 3 : 1

  pushHudCursor(tabId, x, y, { click: true })

  await sendDebuggerCommand(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved', x, y, button: 'none',
  }, { label: 'Input.dispatchMouseEvent.mouseMoved' })

  for (let i = 1; i <= clicks; i++) {
    await sendDebuggerCommand(tabId, 'Input.dispatchMouseEvent', {
      type: 'mousePressed', x, y, button, clickCount: i,
    }, { label: 'Input.dispatchMouseEvent.mousePressed' })
    await sendDebuggerCommand(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button, clickCount: i,
    }, { label: 'Input.dispatchMouseEvent.mouseReleased' })
  }
}

/**
 * Scroll a backendDOMNodeId into view and compute its viewport center coordinates.
 * Works across Shadow DOM and iframes.
 */
export async function resolveBackendNodeCenter(tabId, backendNodeId) {
  await sendDebuggerCommand(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {})

  try {
    const box = await sendDebuggerCommand(tabId, 'DOM.getBoxModel', { backendNodeId })
    const quad = box?.model?.content || box?.model?.border
    if (Array.isArray(quad) && quad.length >= 8) {
      const xs = [quad[0], quad[2], quad[4], quad[6]]
      const ys = [quad[1], quad[3], quad[5], quad[7]]
      const minX = Math.min(...xs)
      const maxX = Math.max(...xs)
      const minY = Math.min(...ys)
      const maxY = Math.max(...ys)
      return {
        cx: (minX + maxX) / 2,
        cy: (minY + maxY) / 2,
        rect: {
          x: Math.round(minX),
          y: Math.round(minY),
          w: Math.round(maxX - minX),
          h: Math.round(maxY - minY),
        },
      }
    }
  } catch { /* fallback to Runtime.callFunctionOn */ }

  const resolved = await sendDebuggerCommand(tabId, 'DOM.resolveNode', { backendNodeId })
  const objectId = resolved?.object?.objectId
  if (!objectId) throw new Error(`Cannot resolve backendNodeId ${backendNodeId}`)
  const rectRes = await sendDebuggerCommand(tabId, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: `function() {
      const r = this.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    }`,
    returnByValue: true,
  })
  const r = rectRes?.result?.value
  if (!r || (r.w === 0 && r.h === 0)) {
    throw new Error(`backendNodeId ${backendNodeId} has empty bounding box`)
  }
  return {
    cx: r.x + r.w / 2,
    cy: r.y + r.h / 2,
    rect: {
      x: Math.round(r.x),
      y: Math.round(r.y),
      w: Math.round(r.w),
      h: Math.round(r.h),
    },
  }
}

/**
 * Focus a backendDOMNodeId via CDP DOM.focus with Runtime fallback.
 */
export async function focusBackendNode(tabId, backendNodeId) {
  try {
    await sendDebuggerCommand(tabId, 'DOM.focus', { backendNodeId })
    return
  } catch {
    const resolved = await sendDebuggerCommand(tabId, 'DOM.resolveNode', { backendNodeId })
    const objectId = resolved?.object?.objectId
    if (!objectId) throw new Error(`Cannot focus backendNodeId ${backendNodeId}`)
    await sendDebuggerCommand(tabId, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function() { if (typeof this.focus === "function") this.focus(); }',
    })
  }
}
