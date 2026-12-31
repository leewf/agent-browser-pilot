/**
 * Extension.moveMouse — Mouse hover simulation.
 *
 * Dispatches mousemove and mouseover events to trigger hover states.
 * Supports coordinate-based and element-based targeting.
 */

import {
  resolveBackendNodeCenter,
  resolveScriptTarget,
  sendDebuggerCommand,
  unwrapScriptResult,
} from './helpers.js'
import { resolveRef as resolveAxRef } from './cdp-snapshot.js'
import { pushHudCursor } from './hud-bridge.js'

export async function extMoveMouse(tabId, params = {}) {
  if (params.axRef || params.backendNodeId != null) {
    let backendNodeId = params.backendNodeId
    if (params.axRef) {
      const entry = resolveAxRef(tabId, params.axRef)
      if (!entry) return { success: false, code: 'STALE_REF', error: `Unknown or stale axRef: ${params.axRef}. Run Extension.axSnapshot again.` }
      backendNodeId = entry.backendNodeId
    }
    const { cx, cy } = await resolveBackendNodeCenter(tabId, backendNodeId)
    pushHudCursor(tabId, cx, cy, { click: false })
    await sendDebuggerCommand(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: cx, y: cy, button: 'none',
    })
    return {
      success: true,
      ...(params.axRef ? { axRef: params.axRef } : {}),
      backendNodeId,
      native: true,
      position: { x: Math.round(cx), y: Math.round(cy) },
    }
  }

  const results = await chrome.scripting.executeScript({
    target: resolveScriptTarget(tabId, params.frameId),
    func: (p) => {
      function deepQuery(root, sel) {
        const found = root.querySelector(sel)
        if (found) return found
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) {
            const inner = deepQuery(el.shadowRoot, sel)
            if (inner) return inner
          }
        }
        return null
      }

      let el, cx, cy

      if (p.ref !== undefined) {
        if (p.index != null || p.selector != null || p.x != null || p.y != null) {
          return { success: false, code: 'INVALID_PARAMS', error: 'ref 不能与 index、selector 或坐标混用' }
        }
        const resolved = globalThis.__pilotPageToolsV1?.resolve(p.ref)
        if (!resolved?.node) {
          return { success: false, code: 'STALE_REF', error: resolved?.error || '元素引用无效或所属文档已切换' }
        }
        el = resolved.node
      } else if (p.index) {
        el = deepQuery(document, `[data-pilot-idx="${p.index}"]`)
      } else if (p.selector) {
        el = deepQuery(document, p.selector)
      }

      if (el) {
        const rect = el.getBoundingClientRect()
        cx = rect.left + rect.width / 2
        cy = rect.top + rect.height / 2
      } else if (p.x != null && p.y != null) {
        const vw = window.innerWidth
        const vh = window.innerHeight
        cx = p.viewportWidth ? (p.x / p.viewportWidth) * vw : p.x
        cy = p.viewportHeight ? (p.y / p.viewportHeight) * vh : p.y
        el = document.elementFromPoint(cx, cy)
        if (el?.shadowRoot) {
          const inner = el.shadowRoot.elementFromPoint(cx, cy)
          if (inner) el = inner
        }
      }

      if (!el) return { success: false, error: 'Target element not found' }

      const eventOpts = {
        bubbles: true, cancelable: true, composed: true,
        clientX: cx, clientY: cy, view: window,
      }

      el.dispatchEvent(new MouseEvent('mouseover', eventOpts))
      el.dispatchEvent(new MouseEvent('mouseenter', { ...eventOpts, bubbles: false }))
      el.dispatchEvent(new MouseEvent('mousemove', eventOpts))

      return {
        success: true,
        tag: el.tagName.toLowerCase(),
        text: (el.textContent || '').trim().slice(0, 80),
        position: { x: Math.round(cx), y: Math.round(cy) },
      }
    },
    args: [params || {}],
  })
  const res = unwrapScriptResult(results, 'Extension.moveMouse')
  if (res?.success && res.position) {
    pushHudCursor(tabId, res.position.x, res.position.y, { click: false })
  }
  return res
}
