import { unwrapScriptResult } from './helpers.js'

const PAGE_READS = new Set([
  'Extension.snapshot', 'Extension.snapshotDiff', 'Extension.waitFor', 'Extension.captureRegion',
])
const REF_ACTIONS = new Set(['Extension.click', 'Extension.input', 'Extension.moveMouse'])
const PAGE_ACTIONS = new Set([
  ...REF_ACTIONS, 'Extension.pressKey', 'Extension.scroll', 'Extension.ensureZoom',
  'Page.navigate', 'Page.reload',
])
const LEGACY_READS = new Set([
  'Extension.getViewportInfo', 'Extension.extractContent', 'Extension.findKeyword',
  'Extension.markElements', 'Extension.captureViewport', 'Extension.captureHighlightedViewport',
])
const WAIT_STATES = new Set(['attached', 'detached', 'visible', 'hidden', 'enabled', 'disabled', 'text', 'ready', 'url', 'stable'])
const TARGET_STATES = new Set(['attached', 'detached', 'visible', 'hidden', 'enabled', 'disabled'])
const MAX_HISTORY = 48
const MAX_ACTIONS = 50

function pageError(code, message) {
  return Object.assign(new Error(message), { code })
}

function invalid(message) {
  return pageError('INVALID_PARAMS', message)
}

function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${name} 必须为对象`)
  return value
}

function string(value, name, maxLength = 2048) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw invalid(`${name} 必须为长度不超过 ${maxLength} 的非空字符串`)
  }
  return value
}

function integer(value, fallback, min, max, name) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min || value > max) throw invalid(`${name} 必须为 ${min} 至 ${max} 的整数`)
  return value
}

function flag(value, fallback, name) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw invalid(`${name} 必须为布尔值`)
  return value
}

function timeout(params, fallback = 10000) {
  return integer(params.timeoutMs, fallback, 1, 60000, 'timeoutMs')
}

// 只停止等待和后续动作。Chrome 已接收的调用可能继续执行。
function createScope(parent, duration) {
  const controller = new AbortController()
  const cancel = () => controller.abort(parent.reason?.code === 'TIMEOUT'
    ? parent.reason : pageError('CANCELLED', '页面操作已取消'))
  if (parent?.aborted) cancel()
  else parent?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(pageError('TIMEOUT', '页面操作超时')), duration)
  const { signal } = controller

  function run(operation) {
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      Promise.resolve().then(() => {
        signal.throwIfAborted()
        return operation()
      }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
  }

  function delay(durationMs) {
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const timerId = setTimeout(() => {
        signal.removeEventListener('abort', abort)
        resolve()
      }, durationMs)
      function abort() {
        clearTimeout(timerId)
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  return {
    signal, run, delay,
    close() {
      clearTimeout(timer)
      parent?.removeEventListener('abort', cancel)
    },
  }
}

function snapshotOptions(params, prior = {}) {
  return {
    selector: params.selector === undefined ? prior.selector : string(params.selector, 'selector'),
    maxElements: integer(params.maxElements, prior.maxElements ?? 80, 1, 400, 'maxElements'),
    includeRects: flag(params.includeRects, prior.includeRects ?? false, 'includeRects'),
    includeText: flag(params.includeText, prior.includeText ?? false, 'includeText'),
    maxTextChars: integer(params.maxTextChars, prior.maxTextChars ?? 1000, 1, 10000, 'maxTextChars'),
  }
}

function locator(params) {
  if (params.selector !== undefined && params.ref !== undefined) throw invalid('selector 与 ref 只能提供一个')
  return {
    selector: params.selector === undefined ? undefined : string(params.selector, 'selector'),
    ref: params.ref === undefined ? undefined : string(params.ref, 'ref', 100),
  }
}

function waitOptions(params) {
  const target = locator(params)
  const hasTarget = Boolean(target.ref || target.selector)
  let state = params.state
  if (state === undefined) {
    if (params.url !== undefined) state = 'url'
    else if (params.text !== undefined) state = 'text'
    else state = hasTarget ? 'visible' : 'ready'
  }
  if (!WAIT_STATES.has(state)) throw invalid('state 无效')
  if (TARGET_STATES.has(state) && !hasTarget) throw invalid(`${state} 需要 selector 或 ref`)
  if (hasTarget && ['url', 'ready', 'stable'].includes(state)) throw invalid(`${state} 不使用 selector 或 ref`)
  if (state !== 'url' && params.url !== undefined) throw invalid('url 只能用于 url 等待')
  if (state !== 'text' && params.text !== undefined) throw invalid('text 只能用于 text 等待')
  return {
    ...target, state,
    url: state === 'url' ? string(params.url, 'url') : undefined,
    text: state === 'text' ? string(params.text, 'text', 1000) : undefined,
    timeoutMs: timeout(params),
    stableMs: integer(params.stableMs, state === 'stable' ? 300 : 0, 0, 10000, 'stableMs'),
  }
}

function regionOptions(params) {
  const target = locator(params)
  let rect
  if (params.rect !== undefined) {
    if (target.ref || target.selector) throw invalid('rect、selector 与 ref 只能提供一个')
    const { x, y, width, height } = object(params.rect, 'rect')
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) throw invalid('rect 需要有效的 x、y、width、height')
    rect = { x, y, width, height }
  } else if (!target.ref && !target.selector) throw invalid('需要 rect、selector 或 ref')
  const format = params.format ?? 'png'
  if (format !== 'png' && format !== 'jpeg') throw invalid('format 必须为 png 或 jpeg')
  return {
    ...target, rect, format,
    quality: integer(params.quality, 80, 1, 100, 'quality'),
    padding: integer(params.padding, 0, 0, 512, 'padding'),
  }
}

function actionOptions(value, writableOnly = false) {
  const { method, params = {} } = object(value, 'action')
  object(params, 'action.params')
  const writable = PAGE_ACTIONS.has(method)
  if (!writable && (writableOnly || (!PAGE_READS.has(method) && !LEGACY_READS.has(method)))) {
    throw invalid(`页面编排不支持 ${String(method)}`)
  }
  if (REF_ACTIONS.has(method) && params.ref !== undefined) {
    locator(params)
    if (params.index != null || params.x != null || params.y != null) throw invalid('ref 不能与 index 或坐标混用')
  }
  return { method, params, writable }
}

// executeScript 会独立序列化此函数。文档和引用表均保存在扩展隔离世界。
function inspectPage(operation, options) {
  function fingerprint(node) {
    return JSON.stringify([
      node.localName, node.getAttribute('id'), node.getAttribute('role'), node.getAttribute('type'),
      node.getAttribute('href'), node.getAttribute('name'), node.getAttribute('data-testid'),
    ])
  }

  if (globalThis.__pilotPageToolsV1?.document !== document) {
    const id = Array.from(crypto.getRandomValues(new Uint32Array(3)), value => value.toString(36)).join('-')
    const byNode = new WeakMap()
    const byRef = new Map()
    const cleanup = new FinalizationRegistry(ref => byRef.delete(ref))
    let sequence = 0
    const documentRef = document
    globalThis.__pilotPageToolsV1 = {
      id, document: documentRef, revision: 0,
      issue(node) {
        const signature = fingerprint(node)
        const entry = byNode.get(node)
        if (entry?.signature === signature) return entry.ref
        if (entry) byRef.delete(entry.ref)
        const ref = `${id}.${++sequence}`
        byNode.set(node, { ref, signature })
        byRef.set(ref, new WeakRef(node))
        cleanup.register(node, ref)
        return ref
      },
      resolve(ref) {
        const stale = { code: 'STALE_REF', error: '元素引用无效或所属文档已切换' }
        if (document !== documentRef || typeof ref !== 'string' || !ref.startsWith(`${id}.`)) return stale
        const suffix = ref.slice(id.length + 1)
        const issued = Number(suffix)
        if (!Number.isInteger(issued) || issued < 1 || issued > sequence || String(issued) !== suffix) return stale
        const node = byRef.get(ref)?.deref()
        if (!node?.isConnected || node.ownerDocument !== documentRef) return { ...stale, detached: true }
        const entry = byNode.get(node)
        if (entry?.ref !== ref || fingerprint(node) !== entry.signature) return stale
        return { node }
      },
    }
  }
  const registry = globalThis.__pilotPageToolsV1
  const metadata = { token: registry.id, url: location.href, title: document.title.slice(0, 240) }

  if (operation === 'identity') return metadata

  // 穿过开放 Shadow DOM，限制单次扫描的节点数。
  function* descendants(root) {
    const pending = []
    let next = root
    let count = 0
    while (next && count++ < 15000) {
      const node = next
      yield node
      if (node.nextElementSibling && node !== root) pending.push(node.nextElementSibling)
      if (node.firstElementChild) pending.push(node.firstElementChild)
      if (node.shadowRoot?.firstElementChild) pending.push(node.shadowRoot.firstElementChild)
      next = pending.pop()
    }
  }

  function query(selector) {
    const match = document.querySelector(selector)
    if (match) return match
    for (const node of descendants(document.documentElement)) {
      const inner = node.shadowRoot?.querySelector(selector)
      if (inner) return inner
    }
    return null
  }

  function locate() {
    if (options.ref !== undefined) return registry.resolve(options.ref)
    if (!options.selector) return { node: null }
    try {
      return { node: query(options.selector) }
    } catch {
      return { code: 'INVALID_PARAMS', error: '无效的 CSS selector' }
    }
  }

  function visible(node) {
    if (!node?.isConnected || !node.getClientRects().length) return false
    // 浏览器原生判断会同时考虑组合树祖先的 opacity 与 visibility。
    if (node.checkVisibility) {
      return node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    }
    const style = getComputedStyle(node)
    return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.opacity !== '0'
  }

  function ignored(node) {
    for (let current = node; current; current = current.getRootNode?.().host) {
      if (current.closest('[aria-hidden="true"], [inert]')) return true
    }
    return false
  }

  function disabled(node) {
    return node.matches(':disabled') || node.getAttribute('aria-disabled') === 'true'
  }

  function compact(value, maxLength = 120) {
    return (value || '').slice(0, maxLength * 4).replace(/\s+/g, ' ').trim().slice(0, maxLength)
  }

  function semanticRole(node) {
    const role = node.getAttribute('role')?.trim().split(/\s+/, 1)[0]
    if (role && role !== 'none' && role !== 'presentation') return compact(role, 40)
    const tag = node.localName
    if (/^h[1-6]$/.test(tag)) return 'heading'
    if (tag === 'input') {
      const type = node.type || node.getAttribute('type') || 'text'
      if (type === 'hidden') return ''
      if (['checkbox', 'radio', 'range', 'number', 'search'].includes(type)) {
        return { range: 'slider', number: 'spinbutton', search: 'searchbox' }[type] || type
      }
      return ['button', 'submit', 'reset', 'image', 'file'].includes(type) ? 'button' : 'textbox'
    }
    if (tag === 'a' && node.hasAttribute('href')) return 'link'
    if (tag === 'select') return node.multiple || node.size > 1 ? 'listbox' : 'combobox'
    if (node.isContentEditable && !node.parentElement?.isContentEditable) return 'textbox'
    const roleByTag = {
      button: 'button', textarea: 'textbox', summary: 'button', main: 'main', nav: 'navigation',
      form: 'form', article: 'article', dialog: 'dialog', aside: 'complementary', img: 'img',
      progress: 'progressbar', output: 'status',
    }
    if (Object.hasOwn(roleByTag, tag)) return roleByTag[tag]
    return node.hasAttribute('tabindex') || node.hasAttribute('onclick') ? 'generic' : ''
  }

  function describe(node, role, includeRect) {
    const textRole = /^(button|link|heading|tab|menuitem|option|status|alert|checkbox|radio|switch|generic)$/.test(role)
    const root = node.getRootNode?.() || document
    const labelledBy = node.getAttribute('aria-labelledby')?.trim().split(/\s+/).slice(0, 8) || []
    const labelledName = labelledBy.map(id => compact(root.getElementById?.(id)?.textContent)).filter(Boolean).join(' ')
    const nativeLabel = Array.from(node.labels || []).slice(0, 8).map(label => compact(label.textContent)).filter(Boolean).join(' ')
    const label = labelledName || node.getAttribute('aria-label') || nativeLabel || node.getAttribute('alt')
    const text = textRole && !node.isContentEditable ? node.textContent : ''
    const name = compact(label || text || node.getAttribute('title') || node.getAttribute('placeholder'))
    const entry = { ref: registry.issue(node), role, name }
    const states = {}
    if (disabled(node)) states.disabled = true
    for (const attr of ['checked', 'selected', 'expanded', 'pressed', 'required', 'current', 'invalid']) {
      const value = node.getAttribute(`aria-${attr}`)
      if (value === 'true' || value === 'false') states[attr] = value === 'true'
      else if (value) states[attr] = compact(value, 30)
      else if (typeof node[attr] === 'boolean' && node[attr]) states[attr] = true
    }
    if (role === 'heading') states.level = Number(node.getAttribute('aria-level')) || Number(node.localName[1]) || 2
    if (Object.keys(states).length) entry.states = states
    if (includeRect) {
      const rect = node.getBoundingClientRect()
      entry.rect = { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
    }
    return entry
  }

  const target = locate()
  if (target.code && !(operation === 'condition' && target.detached && ['detached', 'hidden'].includes(options.state))) return target
  const { node } = target

  if (operation === 'resolve') return { ...metadata, element: describe(node, semanticRole(node) || 'generic', true) }

  if (operation === 'condition') {
    let matched
    switch (options.state) {
      case 'ready': matched = document.readyState === 'interactive' || document.readyState === 'complete'; break
      case 'url': matched = location.href.includes(options.url); break
      case 'attached': matched = Boolean(node); break
      case 'detached': matched = !node; break
      case 'visible': matched = visible(node) && !ignored(node); break
      case 'hidden': matched = !visible(node) || ignored(node); break
      case 'enabled': matched = Boolean(node) && !disabled(node); break
      case 'disabled': matched = Boolean(node) && disabled(node); break
      case 'text': {
        const scope = options.selector || options.ref ? node : document.body
        matched = Boolean(scope?.innerText?.includes(options.text))
        break
      }
      case 'stable': {
        if (!registry.observer) {
          registry.observer = new MutationObserver(() => { registry.revision++ })
          registry.observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
        }
        matched = document.readyState !== 'loading'
        break
      }
    }
    return { ...metadata, matched, revision: registry.revision }
  }

  if (operation === 'region') {
    const viewport = window.visualViewport
    const left = viewport?.offsetLeft || 0
    const top = viewport?.offsetTop || 0
    const width = viewport?.width || window.innerWidth
    const height = viewport?.height || window.innerHeight
    const pageX = viewport?.pageLeft ?? window.scrollX
    const pageY = viewport?.pageTop ?? window.scrollY
    const rect = node?.getBoundingClientRect()
    if (!options.rect && (!node || !visible(node) || rect.width <= 0 || rect.height <= 0)) {
      return { code: 'TARGET_NOT_VISIBLE', error: '未找到可截图的可见元素' }
    }
    const area = options.rect || { x: rect.left - left, y: rect.top - top, width: rect.width, height: rect.height }
    const x = Math.max(0, Math.floor(area.x - options.padding))
    const y = Math.max(0, Math.floor(area.y - options.padding))
    const right = Math.min(width, Math.ceil(area.x + area.width + options.padding))
    const bottom = Math.min(height, Math.ceil(area.y + area.height + options.padding))
    if (right <= x || bottom <= y) return { code: 'REGION_OUTSIDE_VIEWPORT', error: '截图区域不在当前视口内' }
    return { ...metadata, pageX, pageY, dpr: window.devicePixelRatio || 1, rect: { x, y, width: right - x, height: bottom - y } }
  }

  const root = options.selector ? node : document.body
  const elements = []
  const text = []
  let textLength = 0
  let visited = 0
  let truncated = false
  for (const candidate of descendants(root)) {
    visited++
    const role = semanticRole(candidate)
    const textBlock = options.includeText && textLength < options.maxTextChars && /^(h[1-6]|p|li|pre|blockquote)$/.test(candidate.localName)
    if (!role && !textBlock) continue
    if (!visible(candidate) || ignored(candidate)) continue
    if (textBlock) {
      const content = compact(candidate.innerText, options.maxTextChars - textLength)
      if (content) {
        text.push(content)
        textLength += content.length + 1
      }
    }
    if (!role) continue
    if (elements.length >= options.maxElements) {
      truncated = true
      if (!options.includeText || textLength >= options.maxTextChars) break
      continue
    }
    elements.push(describe(candidate, role, options.includeRects))
  }
  const result = { ...metadata, elements, truncated: truncated || visited >= 15000 }
  if (options.selector) result.scopeFound = Boolean(root)
  if (options.includeText) result.text = text.join('\n').slice(0, options.maxTextChars)
  return result
}

async function inspect(tabId, operation, options, scope) {
  const label = `Extension page ${operation}`
  const results = await scope.run(() => chrome.scripting.executeScript({
    target: { tabId }, func: inspectPage, args: [operation, options],
  }))
  const data = unwrapScriptResult(results, label)
  if (data?.code) throw pageError(data.code, data.error)
  if (!data) throw pageError('NO_DOCUMENT', '页面文档不可用')
  const { token, ...payload } = data
  return { ...payload, documentId: results[0].documentId || token }
}

function failure(error, fallback) {
  return { success: false, code: error?.code || fallback, error: error?.message || String(error) }
}

function diffSnapshots(base, current, snapshotId, resetReason) {
  const common = { snapshotId: current.snapshotId, baseSnapshotId: snapshotId, documentId: current.documentId }
  if (resetReason) return { ...common, reset: true, reason: resetReason, snapshot: current }
  const previous = new Map(base.elements.map(entry => [entry.ref, entry]))
  const added = []
  const changed = []
  for (const entry of current.elements) {
    const oldEntry = previous.get(entry.ref)
    if (!oldEntry) added.push(entry)
    else if (JSON.stringify(oldEntry) !== JSON.stringify(entry)) changed.push(entry)
    previous.delete(entry.ref)
  }
  const removed = [...previous.keys()]
  const removedSet = new Set(removed)
  const defaultOrder = base.elements.filter(entry => !removedSet.has(entry.ref)).concat(added).map(entry => entry.ref)
  const diff = { ...common, reset: false, added, removed, changed }
  const order = current.elements.map(entry => entry.ref)
  if (order.some((ref, index) => ref !== defaultOrder[index])) diff.order = order
  for (const field of ['url', 'title', 'text', 'truncated', 'scopeFound']) {
    if (current[field] !== base[field]) diff[field] = current[field]
  }
  return diff
}

export function createPageTools({ dispatchAction } = {}) {
  if (typeof dispatchAction !== 'function') throw new TypeError('dispatchAction 必须为函数')
  const history = new Map()
  let sequence = 0
  let namespace

  async function snapshot(tabId, options, scope) {
    const data = await inspect(tabId, 'snapshot', options, scope)
    namespace ??= Array.from(crypto.getRandomValues(new Uint32Array(2)), value => value.toString(36)).join('-')
    const result = { ...data, snapshotId: `${namespace}.${++sequence}` }
    history.set(result.snapshotId, { tabId, options, snapshot: result })
    if (history.size > MAX_HISTORY) history.delete(history.keys().next().value)
    return result
  }

  async function snapshotDiff(tabId, params, scope) {
    const snapshotId = string(params.snapshotId, 'snapshotId', 120)
    const stored = history.get(snapshotId)
    const base = stored?.tabId === tabId ? stored : undefined
    const options = snapshotOptions(params, base?.options)
    const current = await snapshot(tabId, options, scope)
    let reason
    if (!base) reason = 'BASE_NOT_FOUND'
    else if (base.snapshot.documentId !== current.documentId) reason = 'DOCUMENT_CHANGED'
    else if (JSON.stringify(base.options) !== JSON.stringify(options)) reason = 'OPTIONS_CHANGED'
    return diffSnapshots(base?.snapshot, current, snapshotId, reason)
  }

  async function waitFor(tabId, options, parent) {
    const scope = createScope(parent, options.timeoutMs)
    const started = Date.now()
    let last
    let stableKey
    let matchedSince = 0
    let interval = 50
    try {
      while (true) {
        try {
          last = await inspect(tabId, 'condition', options, scope)
        } catch (error) {
          // 导航可销毁在途的只读注入。下一次检查读取当前主文档。
          if (!/frame.*(?:removed|navigated)|document.*(?:unloaded|navigated)|context.*destroyed/i.test(error.message)) throw error
          last = undefined
        }
        const now = Date.now()
        if (last?.matched) {
          const token = options.state === 'stable' ? last.revision : ''
          const key = `${last.documentId}\n${last.url}\n${token}`
          if (stableKey !== key) {
            matchedSince = now
            stableKey = key
          }
          if (now - matchedSince >= options.stableMs) {
            return { success: true, matched: true, elapsedMs: now - started, documentId: last.documentId, url: last.url }
          }
        } else {
          stableKey = undefined
        }
        await scope.delay(interval)
        interval = Math.min(Math.ceil(interval * 1.5), 250)
      }
    } catch (error) {
      return { ...failure(error, 'WAIT_FAILED'), matched: false, elapsedMs: Date.now() - started, documentId: last?.documentId, url: last?.url }
    } finally {
      scope.close()
    }
  }

  async function captureRegion(tabId, options, scope) {
    const region = await inspect(tabId, 'region', options, scope)
    const { rect, dpr, documentId, pageX, pageY } = region
    const { format, quality } = options
    const clip = { x: pageX + rect.x, y: pageY + rect.y, width: rect.width, height: rect.height, scale: 1 / dpr }
    const arguments_ = { format, clip, captureBeyondViewport: false }
    if (format === 'jpeg') arguments_.quality = quality
    const shot = await scope.run(() => chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', arguments_))
    const current = await inspect(tabId, 'identity', {}, scope)
    if (current.documentId !== documentId) throw pageError('DOCUMENT_CHANGED', '截图期间页面文档已切换')
    if (!shot?.data) throw pageError('CAPTURE_FAILED', '浏览器未返回截图数据')
    return { data: shot.data, width: rect.width, height: rect.height, dpr, rect, documentId }
  }

  async function runRead(method, tabId, params, scope) {
    switch (method) {
      case 'Extension.snapshot': return snapshot(tabId, snapshotOptions(params), scope)
      case 'Extension.snapshotDiff': return snapshotDiff(tabId, params, scope)
      case 'Extension.captureRegion': return captureRegion(tabId, regionOptions(params), scope)
    }
  }

  async function runAction(tabId, action, context, scope) {
    const { method, params, writable } = action
    let dispatched = false
    try {
      const result = await scope.run(() => {
        dispatched = true
        if (context.dispatchAction) return context.dispatchAction(method, params, { signal: scope.signal })
        return dispatchAction(method, tabId, params)
      })
      if (result?.success === false || result?.ok === false || result?.errorText) {
        return { method, success: false, result, error: result.error || result.errorText, code: result.code || 'ACTION_FAILED' }
      }
      return { method, success: true, result }
    } catch (error) {
      const result = { method, ...failure(error, 'ACTION_FAILED') }
      const interrupted = scope.signal.aborted || result.code === 'TIMEOUT' || result.code === 'CANCELLED' || /timed?\s*out|timeout/i.test(result.error)
      if (dispatched && writable && interrupted) result.indeterminate = true
      return result
    }
  }

  async function batch(tabId, params, context, scope) {
    if (!Array.isArray(params.actions) || !params.actions.length || params.actions.length > MAX_ACTIONS) {
      throw invalid(`actions 必须包含 1 至 ${MAX_ACTIONS} 项`)
    }
    const actions = params.actions.map(action => actionOptions(action))
    const continueOnError = flag(params.continueOnError, false, 'continueOnError')
    const results = []
    for (const action of actions) {
      const result = await runAction(tabId, action, context, scope)
      results.push(result)
      if (scope.signal.aborted || result.indeterminate || (!continueOnError && !result.success)) {
        return { success: false, results, stoppedAt: results.length - 1, code: scope.signal.reason?.code || result.code }
      }
    }
    return { success: results.every(item => item.success), results }
  }

  async function actAndObserve(tabId, params, context, scope) {
    const action = actionOptions(params.action, true)
    const options = params.snapshot === false ? null : snapshotOptions(params.snapshot === undefined ? {} : object(params.snapshot, 'snapshot'))
    const wait = params.waitFor === undefined ? null : waitOptions(object(params.waitFor, 'waitFor'))
    const before = options ? await snapshot(tabId, options, scope) : null
    const outcome = { action: await runAction(tabId, action, context, scope) }
    if (outcome.action.success && wait) outcome.verification = await waitFor(tabId, wait, scope.signal)
    if (before && !scope.signal.aborted) {
      try {
        outcome.observation = await snapshotDiff(tabId, { snapshotId: before.snapshotId }, scope)
      } catch (error) {
        outcome.observation = failure(error, 'OBSERVATION_FAILED')
      }
    }
    if (scope.signal.aborted) outcome.code = scope.signal.reason.code
    return {
      success: !outcome.code && outcome.action.success && outcome.verification?.success !== false && outcome.observation?.success !== false,
      ...outcome,
    }
  }

  return {
    async handle(method, tabId, params = {}, context = {}) {
      if (!PAGE_READS.has(method) && method !== 'Extension.batch' && method !== 'Extension.actAndObserve') return undefined
      object(params, 'params')
      if (method === 'Extension.waitFor') return waitFor(tabId, waitOptions(params), context.signal)
      const scope = createScope(context.signal, timeout(params, method === 'Extension.actAndObserve' ? 15000 : 10000))
      try {
        if (method === 'Extension.batch') return await batch(tabId, params, context, scope)
        if (method === 'Extension.actAndObserve') return await actAndObserve(tabId, params, context, scope)
        return await runRead(method, tabId, params, scope)
      } finally {
        scope.close()
      }
    },
    async resolveRef(tabId, ref, context = {}) {
      const scope = createScope(context.signal, 10000)
      try {
        return await inspect(tabId, 'resolve', { ref: string(ref, 'ref', 100) }, scope)
      } finally {
        scope.close()
      }
    },
  }
}
