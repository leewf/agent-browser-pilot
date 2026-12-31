/**
 * Extension.* virtual CDP commands.
 *
 * These commands are NOT part of the Chrome Debugger Protocol —
 * they use chrome.scripting.executeScript to inject page-level scripts
 * and chrome.tabs / chrome.debugger for viewport/zoom/screenshot operations.
 *
 * This avoids the need for a persistent content script while providing
 * capabilities similar to Manus (content extraction, element marking, etc).
 */

import {
  dispatchNativeMouseClick,
  focusBackendNode,
  resolveBackendNodeCenter,
  resolveScriptTarget,
  sendDebuggerCommand,
  unwrapScriptResult,
} from './helpers.js'
import { resolveRef as resolveAxRef } from './cdp-snapshot.js'
import { pushHudCursor } from './hud-bridge.js'
import { CDP_COMMAND_TIMEOUT } from '../cdp/commands/utils.js'

// ── Viewport & Zoom ──

function resolveBackendNodeIdFromParams(tabId, params) {
  if (params?.axRef) {
    const entry = resolveAxRef(tabId, params.axRef)
    if (!entry) return { error: `Unknown or stale axRef: ${params.axRef}. Run Extension.axSnapshot again.` }
    return { backendNodeId: entry.backendNodeId, axRef: params.axRef }
  }
  if (typeof params?.backendNodeId === 'number' && Number.isInteger(params.backendNodeId)) {
    return { backendNodeId: params.backendNodeId }
  }
  return null
}

export async function extGetViewportInfo(tabId) {
  const result = await sendDebuggerCommand(tabId, 'Runtime.evaluate', {
    expression: `JSON.stringify({
      width: window.innerWidth,
      height: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      zoom: window.innerWidth > 0 ? Math.round(window.outerWidth / window.innerWidth * 100) / 100 : 1,
    })`,
    returnByValue: true,
  })
  return JSON.parse(result?.result?.value || '{}')
}

export async function extEnsureZoom(tabId, params) {
  const targetZoom = typeof params?.zoom === 'number' ? params.zoom : 1
  const currentZoom = await chrome.tabs.getZoom(tabId)
  if (Math.abs(currentZoom - targetZoom) > 0.01) {
    await chrome.tabs.setZoom(tabId, targetZoom)
    await new Promise((r) => setTimeout(r, 150))
    return { changed: true, from: currentZoom, to: targetZoom }
  }
  return { changed: false, current: currentZoom }
}

// ── Screenshot ──

export async function extCaptureViewport(tabId, params) {
  const format = params?.format || 'png'
  const quality = params?.quality || 80
  const METRICS_TIMEOUT_MS = 3000

  let vp = null
  try {
    const vpResult = await sendDebuggerCommand(tabId, 'Runtime.evaluate', {
      expression: `(async () => {
        if (document.visibilityState === 'visible') {
          await new Promise((r) => {
            const t = setTimeout(r, 1500)
            requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r() }))
          })
        }
        const vv = window.visualViewport
        return JSON.stringify({
          x: (vv ? vv.pageLeft : window.scrollX) || 0,
          y: (vv ? vv.pageTop : window.scrollY) || 0,
          width: (vv ? vv.width : window.innerWidth) || 1280,
          height: (vv ? vv.height : window.innerHeight) || 720,
          dpr: window.devicePixelRatio || 1,
        })
      })()`,
      awaitPromise: true,
      returnByValue: true,
    }, { timeoutMs: METRICS_TIMEOUT_MS, label: 'extCaptureViewport.metrics' })
    vp = JSON.parse(vpResult?.result?.value || 'null')
  } catch {
    vp = null
  }

  if (!vp) {
    const fallbackShot = await sendDebuggerCommand(tabId, 'Page.captureScreenshot', {
      format,
      quality: format === 'jpeg' ? quality : undefined,
    }, { timeoutMs: CDP_COMMAND_TIMEOUT, label: 'Page.captureScreenshot.fallback' })
    return { data: fallbackShot?.data, width: null, height: null, dpr: 1, fallback: true }
  }

  const dpr = vp.dpr || 1
  const screenshot = await sendDebuggerCommand(tabId, 'Page.captureScreenshot', {
    format,
    quality: format === 'jpeg' ? quality : undefined,
    clip: {
      x: vp.x || 0,
      y: vp.y || 0,
      width: vp.width || 1280,
      height: vp.height || 720,
      scale: 1 / dpr,
    },
    captureBeyondViewport: false,
  }, { timeoutMs: CDP_COMMAND_TIMEOUT, label: 'Page.captureScreenshot' })

  return {
    data: screenshot?.data,
    width: Math.round(vp.width || 1280),
    height: Math.round(vp.height || 720),
    dpr,
  }
}

// ── Content Extraction ──

export async function extExtractContent(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const title = document.title
        || document.querySelector('meta[property="og:title"]')?.content
        || document.querySelector('h1')?.textContent?.trim() || ''

      const main = document.querySelector('main, article, [role="main"], #content, .content')
      const root = main || document.body

      function toMarkdown(el) {
        const lines = []
        const walk = (node) => {
          if (node.nodeType === 3) {
            const t = node.textContent.replace(/\s+/g, ' ').trim()
            if (t) lines.push(t)
            return
          }
          if (node.nodeType !== 1) return
          const tag = node.tagName
          try {
            const style = getComputedStyle(node)
            if (style.display === 'none' || style.visibility === 'hidden') return
          } catch { /* skip check */ }

          if (/^H[1-6]$/.test(tag)) {
            lines.push('\n' + '#'.repeat(+tag[1]) + ' ' + node.textContent.trim())
          } else if (tag === 'P') {
            lines.push('\n' + node.innerText.replace(/\s+/g, ' ').trim())
          } else if (tag === 'LI') {
            lines.push('- ' + node.innerText.replace(/\s+/g, ' ').trim())
          } else if (tag === 'A' && node.href) {
            lines.push(`[${node.textContent.trim()}](${node.href})`)
          } else if (tag === 'IMG' && node.alt) {
            lines.push(`![${node.alt}](${node.src})`)
          } else if (tag === 'PRE' || tag === 'CODE') {
            lines.push('\n```\n' + node.textContent.trim() + '\n```')
          } else if (tag === 'BR') {
            lines.push('\n')
          } else if (tag === 'TABLE') {
            lines.push('\n' + node.innerText.replace(/\t/g, ' | ').trim())
          } else {
            for (const child of node.childNodes) walk(child)
            if (node.shadowRoot) {
              for (const child of node.shadowRoot.childNodes) walk(child)
            }
          }
        }
        walk(el)
        return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
      }

      return {
        title: title.trim(),
        url: location.href,
        content: toMarkdown(root).slice(0, 50000),
      }
    },
  })
  return unwrapScriptResult(results, 'Extension.extractContent')
}

// ── Interactive Element Marking ──

export async function extMarkElements(tabId, params) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (options) => {
      const INTERACTIVE_SELECTOR = [
        'a[href]', 'button', 'input', 'select', 'textarea',
        '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
        '[role="checkbox"]', '[role="radio"]', '[role="switch"]',
        '[contenteditable="true"]', '[onclick]', '[tabindex]:not([tabindex="-1"])',
      ].join(',')

      const SKIP_TAGS = new Set([
        'HTML', 'HEAD', 'BODY', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH', 'META', 'LINK',
      ])

      function deepElementFromPoint(x, y) {
        const el = document.elementFromPoint(x, y)
        if (el?.shadowRoot) {
          const inner = el.shadowRoot.elementFromPoint(x, y)
          if (inner && inner !== el) return inner
        }
        return el
      }

      function isDescendantOrSelf(node, target) {
        let cur = node
        while (cur) {
          if (cur === target) return true
          if (cur.parentElement) { cur = cur.parentElement; continue }
          const root = cur.getRootNode()
          cur = root instanceof ShadowRoot ? root.host : null
        }
        return false
      }

      function isVisible(el, rect, vw, vh) {
        if (rect.right < 0 || rect.bottom < 0 || rect.left > vw || rect.top > vh) return false
        const clipped = {
          left: Math.max(rect.left, 0), top: Math.max(rect.top, 0),
          right: Math.min(rect.right, vw), bottom: Math.min(rect.bottom, vh),
        }
        const cw = clipped.right - clipped.left
        const ch = clipped.bottom - clipped.top
        if (cw < 3 || ch < 3) return false

        const cols = Math.min(4, Math.max(1, Math.round(cw / 20)))
        const rows = Math.min(4, Math.max(1, Math.round(ch / 20)))
        // 保留原采样网格和 30% 阈值，结果已确定时跳过剩余命中测试。
        let remaining = (cols + 1) * (rows + 1)
        const required = Math.ceil(remaining * 0.3)
        let hits = 0
        for (let r = 0; r <= rows; r++) {
          for (let c = 0; c <= cols; c++) {
            const px = clipped.left + (cols > 0 ? (c / cols) * cw : cw / 2)
            const py = clipped.top + (rows > 0 ? (r / rows) * ch : ch / 2)
            const top = deepElementFromPoint(px, py)
            if (top && isDescendantOrSelf(top, el)) hits++
            remaining--
            if (hits >= required) return true
            if (hits + remaining < required) return false
          }
        }
        return false
      }

      // 按原顺序进入开放的 Shadow DOM，达到数量上限后停止遍历。
      function* interactive(root) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT)
        for (let el = walker.nextNode(); el; el = walker.nextNode()) {
          if (SKIP_TAGS.has(el.tagName)) continue
          if (el.matches(INTERACTIVE_SELECTOR)) yield el
          if (el.shadowRoot) yield* interactive(el.shadowRoot)
        }
      }

      const vw = window.innerWidth || 1, vh = window.innerHeight || 1

      const elements = []
      let idx = 1
      const maxElements = options?.maxElements || 200

      const marked = []
      for (const el of interactive(document)) {
        if (idx > maxElements) break
        const rect = el.getBoundingClientRect()
        if (rect.width < 5 || rect.height < 5) continue
        if (rect.right < 0 || rect.bottom < 0 || rect.left > vw || rect.top > vh) continue

        try {
          const style = getComputedStyle(el)
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue
        } catch { /* skip check */ }

        if (!isVisible(el, rect, vw, vh)) continue

        const tag = el.tagName.toLowerCase()
        const text = (el.textContent || el.value || el.placeholder
          || el.getAttribute('aria-label') || el.title || '').trim().slice(0, 100)

        marked.push(el)

        elements.push({
          idx, tag,
          type: el.type || '',
          text,
          role: el.getAttribute('role') || '',
          rect: {
            x: Math.round(rect.left), y: Math.round(rect.top),
            w: Math.round(rect.width), h: Math.round(rect.height),
          },
          center: {
            nx: +(((rect.left + rect.width / 2) / vw).toFixed(4)),
            ny: +(((rect.top + rect.height / 2) / vh).toFixed(4)),
          },
        })
        idx++
        if (idx > maxElements) break
      }

      // 读完布局再集中写入，避免交替读写触发样式重算。
      marked.forEach((el, i) => {
        const value = String(i + 1)
        if (el.getAttribute('data-pilot-idx') !== value) el.setAttribute('data-pilot-idx', value)
      })

      return {
        elements,
        viewport: { width: vw, height: vh, dpr: window.devicePixelRatio || 1 },
        url: location.href,
        title: document.title,
      }
    },
    args: [params || {}],
  })
  return unwrapScriptResult(results, 'Extension.markElements')
}

// ── DOM Actions ──

export async function extClick(tabId, params = {}) {
  const clickType = String(params.clickType || 'single_left').toLowerCase()
  const axResolved = resolveBackendNodeIdFromParams(tabId, params)
  if (axResolved?.error) return { success: false, code: 'STALE_REF', error: axResolved.error }
  if (axResolved?.backendNodeId != null) {
    const { cx, cy } = await resolveBackendNodeCenter(tabId, axResolved.backendNodeId)
    await dispatchNativeMouseClick(tabId, cx, cy, clickType)
    return {
      success: true,
      ...(axResolved.axRef ? { axRef: axResolved.axRef } : {}),
      backendNodeId: axResolved.backendNodeId,
      clickType,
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
      let el
      if (p.ref !== undefined) {
        if (p.index != null || p.selector != null || p.x != null || p.y != null) {
          return { success: false, code: 'INVALID_PARAMS', error: 'ref 不能与 index、selector 或坐标混用' }
        }
        const resolved = globalThis.__pilotPageToolsV1?.resolve(p.ref)
        if (!resolved?.node) {
          return { success: false, code: 'STALE_REF', error: resolved?.error || '元素引用无效或所属文档已切换' }
        }
        el = resolved.node
      } else if (p.index != null) {
        const idx = Number(p.index)
        if (!Number.isInteger(idx) || idx <= 0) return { success: false, error: 'Invalid index' }
        el = deepQuery(document, `[data-pilot-idx="${idx}"]`)
      } else if (p.selector) {
        try { el = deepQuery(document, p.selector) } catch { return { success: false, error: 'Invalid selector' } }
      } else if (p.x != null && p.y != null) {
        const vw = window.innerWidth
        const vh = window.innerHeight
        const cx = p.viewportWidth ? (p.x / p.viewportWidth) * vw : p.x
        const cy = p.viewportHeight ? (p.y / p.viewportHeight) * vh : p.y
        el = document.elementFromPoint(cx, cy)
        if (el?.shadowRoot) {
          const inner = el.shadowRoot.elementFromPoint(cx, cy)
          if (inner) el = inner
        }
      }
      if (!el) return { success: false, error: 'Element not found' }
      el.scrollIntoView({ block: 'center', behavior: 'instant' })
      const rect = el.getBoundingClientRect()
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2

      const clickType = (p.clickType || 'single_left').toLowerCase()
      const useNative = p.native === true

      if (!useNative) {
        const isRight = clickType.includes('right')
        const button = isRight ? 2 : 0
        const baseOpts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button }

        if (clickType === 'double_left') {
          el.dispatchEvent(new MouseEvent('mousedown', { ...baseOpts, detail: 1 }))
          el.dispatchEvent(new MouseEvent('mouseup', { ...baseOpts, detail: 1 }))
          el.dispatchEvent(new MouseEvent('click', { ...baseOpts, detail: 1 }))
          el.dispatchEvent(new MouseEvent('mousedown', { ...baseOpts, detail: 2 }))
          el.dispatchEvent(new MouseEvent('mouseup', { ...baseOpts, detail: 2 }))
          el.dispatchEvent(new MouseEvent('click', { ...baseOpts, detail: 2 }))
          el.dispatchEvent(new MouseEvent('dblclick', { ...baseOpts, detail: 2 }))
        } else if (clickType === 'triple_left') {
          for (let i = 1; i <= 3; i++) {
            el.dispatchEvent(new MouseEvent('mousedown', { ...baseOpts, detail: i }))
            el.dispatchEvent(new MouseEvent('mouseup', { ...baseOpts, detail: i }))
            el.dispatchEvent(new MouseEvent('click', { ...baseOpts, detail: i }))
          }
        } else if (isRight) {
          el.dispatchEvent(new MouseEvent('mousedown', baseOpts))
          el.dispatchEvent(new MouseEvent('mouseup', baseOpts))
          el.dispatchEvent(new MouseEvent('contextmenu', baseOpts))
        } else {
          el.dispatchEvent(new MouseEvent('mousedown', { ...baseOpts, detail: 1 }))
          el.dispatchEvent(new MouseEvent('mouseup', { ...baseOpts, detail: 1 }))
          el.dispatchEvent(new MouseEvent('click', { ...baseOpts, detail: 1 }))
        }
      }

      return { success: true, tag: el.tagName.toLowerCase(), text: (el.textContent || '').trim().slice(0, 80), clickType, _cx: cx, _cy: cy, _native: useNative }
    },
    args: [params],
  })
  const result = unwrapScriptResult(results, 'Extension.click')
  if (result?.success && result._cx != null) {
    if (result._native) {
      await dispatchNativeMouseClick(tabId, result._cx, result._cy, result.clickType || clickType)
      result.native = true
    } else if (params.ripple !== false) {
      pushHudCursor(tabId, result._cx, result._cy, { click: true })
    }
  }
  if (result) {
    delete result._cx
    delete result._cy
    delete result._native
  }
  return result
}

export async function extInput(tabId, params = {}) {
  const text = String(params.text ?? '')
  const shouldClear = params.clear !== false
  const axResolved = resolveBackendNodeIdFromParams(tabId, params)
  if (axResolved?.error) return { success: false, code: 'STALE_REF', error: axResolved.error }

  if (axResolved?.backendNodeId != null) {
    const { backendNodeId } = axResolved
    await focusBackendNode(tabId, backendNodeId)
    if (shouldClear) {
      const resolved = await sendDebuggerCommand(tabId, 'DOM.resolveNode', { backendNodeId }).catch(() => null)
      const objectId = resolved?.object?.objectId
      if (objectId) {
        await sendDebuggerCommand(tabId, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: `function() {
            if (typeof this.select === 'function') { this.select(); }
            else if (this.isContentEditable) { document.execCommand('selectAll'); }
            else if ('value' in this) { this.value = ''; this.dispatchEvent(new Event('input', { bubbles: true })); }
          }`,
        }).catch(() => {})
      }
    }
    await sendDebuggerCommand(tabId, 'Input.insertText', { text })
    return {
      success: true,
      native: true,
      ...(axResolved.axRef ? { axRef: axResolved.axRef } : {}),
      backendNodeId,
    }
  }

  const useNative = params.native === true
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
      let el
      if (p.ref !== undefined) {
        if (p.index != null || p.selector != null || p.x != null || p.y != null) {
          return { success: false, code: 'INVALID_PARAMS', error: 'ref 不能与 index、selector 或坐标混用' }
        }
        const resolved = globalThis.__pilotPageToolsV1?.resolve(p.ref)
        if (!resolved?.node) {
          return { success: false, code: 'STALE_REF', error: resolved?.error || '元素引用无效或所属文档已切换' }
        }
        el = resolved.node
      } else if (p.index != null) {
        const idx = Number(p.index)
        if (!Number.isInteger(idx) || idx <= 0) return { success: false, error: 'Invalid index' }
        el = deepQuery(document, `[data-pilot-idx="${idx}"]`)
      } else if (p.selector) {
        try { el = deepQuery(document, p.selector) } catch { return { success: false, error: 'Invalid selector' } }
      }
      if (!el) return { success: false, error: 'Element not found' }

      el.focus()
      if (p.native) {
        if (p.clear !== false) {
          if (typeof el.select === 'function') el.select()
          else if (el.getAttribute('contenteditable') === 'true') document.execCommand('selectAll')
        }
        return { success: true, _native: true }
      }
      const tag = el.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        const proto = tag === 'SELECT' ? HTMLSelectElement.prototype
          : tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype
        const nativeSet = Object.getOwnPropertyDescriptor(proto, 'value')?.set
        if (nativeSet) nativeSet.call(el, p.text || '')
        else el.value = p.text || ''
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
      } else if (el.getAttribute('contenteditable') === 'true') {
        el.focus()
        document.execCommand('selectAll')
        document.execCommand('insertText', false, p.text || '')
      }
      return { success: true }
    },
    args: [{ ...params, text, native: useNative, clear: shouldClear }],
  })
  const result = unwrapScriptResult(results, 'Extension.input')
  if (result?.success && result._native) {
    await sendDebuggerCommand(tabId, 'Input.insertText', { text })
    delete result._native
    result.native = true
  }
  return result
}

export async function extUploadFile(tabId, params = {}) {
  const files = Array.isArray(params.files) ? params.files.filter((f) => typeof f === 'string' && f.trim()) : []
  if (files.length === 0) {
    throw new Error('Extension.uploadFile requires a non-empty files array')
  }

  let backendNodeId = null
  const axResolved = resolveBackendNodeIdFromParams(tabId, params)
  if (axResolved?.error) return { success: false, code: 'STALE_REF', error: axResolved.error }
  if (axResolved?.backendNodeId != null) {
    backendNodeId = axResolved.backendNodeId
  } else if (params.selector) {
    const doc = await sendDebuggerCommand(tabId, 'DOM.getDocument', { depth: 0 })
    const found = await sendDebuggerCommand(tabId, 'DOM.querySelector', {
      nodeId: doc?.root?.nodeId,
      selector: String(params.selector),
    })
    if (!found?.nodeId) return { success: false, error: `File input not found: ${params.selector}` }
    const described = await sendDebuggerCommand(tabId, 'DOM.describeNode', { nodeId: found.nodeId })
    backendNodeId = described?.node?.backendNodeId || null
  }

  if (!backendNodeId) {
    return { success: false, error: 'Extension.uploadFile requires axRef, backendNodeId, or selector' }
  }

  await sendDebuggerCommand(tabId, 'DOM.setFileInputFiles', { backendNodeId, files })
  return { success: true, count: files.length, backendNodeId }
}
