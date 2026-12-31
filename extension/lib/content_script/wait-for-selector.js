/**
 * Extension.waitForSelector — Wait for a DOM element (including shadow roots)
 * using MutationObserver + lightweight fallback polling.
 */

import { unwrapScriptResult } from './helpers.js'
import { withTimeout } from '../cdp/commands/utils.js'

export async function extWaitForSelector(tabId, params) {
  const selector = typeof params?.selector === 'string' ? params.selector.trim() : ''
  if (!selector) {
    throw new Error('Extension.waitForSelector requires a non-empty selector')
  }
  const timeoutMs = Math.min(60000, Math.max(100, Number(params?.timeoutMs) || 10000))
  const visible = params?.visible === true
  const hidden = params?.hidden === true
  const pollMs = Math.min(1000, Math.max(50, Number(params?.pollMs) || 100))

  const results = await withTimeout(
    chrome.scripting.executeScript({
      target: { tabId },
      func: async (p) => {
        const start = performance.now()

        function elapsed() {
          return Math.round(performance.now() - start)
        }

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

        function isElVisible(el) {
          const rect = el.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) return false
          try {
            const style = getComputedStyle(el)
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
              return false
            }
          } catch { /* ignore */ }
          return true
        }

        function evaluateNow() {
          let el
          try {
            el = deepQuery(document, p.selector)
          } catch {
            return { found: false, error: 'Invalid selector', elapsedMs: elapsed() }
          }

          if (p.hidden) {
            if (!el || !isElVisible(el)) {
              return { found: false, hidden: true, elapsedMs: elapsed() }
            }
            return null
          }

          if (el && (!p.visible || isElVisible(el))) {
            const r = el.getBoundingClientRect()
            return {
              found: true,
              tag: el.tagName.toLowerCase(),
              text: (el.textContent || el.value || '').trim().slice(0, 120),
              rect: {
                x: Math.round(r.left),
                y: Math.round(r.top),
                w: Math.round(r.width),
                h: Math.round(r.height),
              },
              elapsedMs: elapsed(),
            }
          }
          return null
        }

        const immediate = evaluateNow()
        if (immediate) return immediate

        return new Promise((resolve) => {
          let settled = false
          let observer = null
          let pollTimer = null
          let timeoutTimer = null

          function done(res) {
            if (settled) return
            settled = true
            if (observer) observer.disconnect()
            if (pollTimer) clearInterval(pollTimer)
            if (timeoutTimer) clearTimeout(timeoutTimer)
            resolve(res)
          }

          function check() {
            const res = evaluateNow()
            if (res) done(res)
          }

          const root = document.documentElement || document
          if (typeof MutationObserver !== 'undefined' && root) {
            observer = new MutationObserver(check)
            observer.observe(root, { childList: true, subtree: true, attributes: true })
          }

          pollTimer = setInterval(check, p.pollMs)
          timeoutTimer = setTimeout(() => {
            done({ found: false, timedOut: true, elapsedMs: elapsed() })
          }, p.timeoutMs)
        })
      },
      args: [{ selector, timeoutMs, visible, hidden, pollMs }],
    }),
    timeoutMs + 5000,
    'Extension.waitForSelector',
  )
  return unwrapScriptResult(results, 'Extension.waitForSelector')
}
