import assert from 'node:assert/strict'
import test from 'node:test'
import { createPageTools } from '../extension/lib/content_script/page-tools.js'
import { extMoveMouse } from '../extension/lib/content_script/move-mouse.js'

function fixture(t, dispatchAction = async () => ({ success: true })) {
  let sequence = 0
  let document
  let location
  const clips = []

  function element(tag, text, attributes = {}, children = []) {
    const node = {
      localName: tag, textContent: text, innerText: text, children, isConnected: true,
      get firstElementChild() { return this.children[0] ?? null },
      get nextElementSibling() {
        const siblings = this.parentElement?.children
        return siblings?.[siblings.indexOf(this) + 1] ?? null
      },
      getAttribute: name => attributes[name] ?? null,
      hasAttribute: name => Object.hasOwn(attributes, name),
      matches: selector => selector === ':disabled' ? Boolean(attributes.disabled) : selector === `#${attributes.id}`,
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 50, height: 30 }),
      getClientRects: () => [{}],
      closest: () => null,
    }
    for (const child of children) child.parentElement = node
    return node
  }

  function load(nodes, url = 'https://fixture.invalid/') {
    const body = element('body', '', {}, nodes)
    document = {
      id: `document-${++sequence}`, title: '页面', readyState: 'complete', body,
      documentElement: element('html', '', {}, [body]),
      querySelector: selector => nodes.find(node => node.matches(selector)) ?? null,
      getElementById: id => nodes.find(node => node.getAttribute('id') === id) ?? null,
    }
    for (const node of [body, document.documentElement, ...nodes]) node.ownerDocument = document
    location = { href: url }
  }
  load([])

  const chrome = {
    scripting: { executeScript: async ({ target, func, args }) => {
      if (target.documentIds && !target.documentIds.includes(document.id)) throw new Error('No document')
      const documentId = document.id
      return [{ documentId, result: await func(...args) }]
    } },
    debugger: { sendCommand: async (_target, command, params) => {
      assert.equal(command, 'Page.captureScreenshot')
      clips.push(params.clip)
      return { data: 'screenshot' }
    } },
  }
  const globals = {
    chrome, document: () => document, location: () => location,
    window: { innerWidth: 100, innerHeight: 80, devicePixelRatio: 2, scrollX: 100, scrollY: 200 },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    MouseEvent: class { constructor(type) { this.type = type } },
    __pilotPageToolsV1: undefined,
  }
  for (const [key, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key)
    const accessor = key === 'document' || key === 'location'
    const descriptor = accessor ? { get: value } : { value, writable: true }
    Object.defineProperty(globalThis, key, { configurable: true, ...descriptor })
    t.after(() => prior ? Object.defineProperty(globalThis, key, prior) : delete globalThis[key])
  }
  return { ...createPageTools({ dispatchAction }), element, load, clips, getDocument: () => document }
}

test('快照保留元素引用，差异只报告变动并拒绝已替换节点的引用', async t => {
  const tools = fixture(t)
  const submit = tools.element('button', '提交', { id: 'submit' })
  const heading = tools.element('h1', '设置')
  tools.load([heading, submit])
  const first = await tools.handle('Extension.snapshot', 1)
  assert.deepEqual(first.elements.map(({ role, name }) => [role, name]), [['heading', '设置'], ['button', '提交']])
  const ref = first.elements[1].ref
  assert.equal((await tools.handle('Extension.snapshot', 1)).elements[1].ref, ref)
  submit.innerText = submit.textContent = '保存'
  const diff = await tools.handle('Extension.snapshotDiff', 1, { snapshotId: first.snapshotId })
  assert.equal(diff.reset, false)
  assert.deepEqual(diff.changed.map(node => [node.ref, node.name]), [[ref, '保存']])
  assert.deepEqual(diff.added, [])
  assert.deepEqual(diff.removed, [])
  const replacement = tools.element('button', '保存', { id: 'submit' })
  replacement.ownerDocument = tools.getDocument()
  submit.isConnected = false
  tools.getDocument().body.children[1] = replacement
  await assert.rejects(tools.resolveRef(1, ref), { code: 'STALE_REF' })
})

test('同网址切换文档后引用失效，增量快照回退完整结果', async t => {
  const tools = fixture(t)
  tools.load([tools.element('button', '提交')])
  const first = await tools.handle('Extension.snapshot', 1)
  tools.load([tools.element('button', '提交')])
  const diff = await tools.handle('Extension.snapshotDiff', 1, { snapshotId: first.snapshotId })
  assert.equal(diff.reset, true)
  assert.equal(diff.reason, 'DOCUMENT_CHANGED')
  assert.notEqual(diff.snapshot.documentId, first.documentId)
  await assert.rejects(tools.resolveRef(1, first.elements[0].ref), { code: 'STALE_REF' })
})

test('实际悬停处理器在动作注入内拒绝跨文档引用', async t => {
  const tools = fixture(t)
  const events = []
  const first = tools.element('button', '提交', { id: 'submit' })
  first.tagName = 'BUTTON'
  first.dispatchEvent = event => events.push(event.type)
  tools.load([first])
  const snapshot = await tools.handle('Extension.snapshot', 1)
  const { ref } = snapshot.elements[0]
  assert.equal((await extMoveMouse(1, { ref })).success, true)
  assert.deepEqual(events, ['mouseover', 'mouseenter', 'mousemove'])

  const replacement = tools.element('button', '提交', { id: 'submit' })
  replacement.dispatchEvent = () => events.push('replacement')
  tools.load([replacement])
  assert.equal((await extMoveMouse(1, { ref })).code, 'STALE_REF')
  assert.deepEqual(events, ['mouseover', 'mouseenter', 'mousemove'])
})

test('局部截图使用文档坐标并裁剪到视口，直接请求截图区域', async t => {
  const tools = fixture(t)
  const button = tools.element('button', '确定', { id: 'confirm' })
  tools.load([button])
  const result = await tools.handle('Extension.captureRegion', 1, { selector: '#confirm', padding: 15 })
  assert.deepEqual(tools.clips, [{ x: 100, y: 205, width: 75, height: 60, scale: 0.5 }])
  assert.deepEqual(result.rect, { x: 0, y: 5, width: 75, height: 60 })
  assert.equal(result.data, 'screenshot')
})

test('智能等待先检查条件，支持取消并区分超时', async t => {
  const tools = fixture(t)
  tools.load([tools.element('button', '确认', { id: 'confirm' })])
  const ready = await tools.handle('Extension.waitFor', 1, { selector: '#confirm', state: 'visible' })
  assert.equal(ready.matched, true)
  const timeout = await tools.handle('Extension.waitFor', 1, { selector: '#missing', timeoutMs: 5 })
  assert.equal(timeout.code, 'TIMEOUT')
  const controller = new AbortController()
  const waiting = tools.handle('Extension.waitFor', 1, { selector: '#missing' }, { signal: controller.signal })
  controller.abort()
  assert.equal((await waiting).code, 'CANCELLED')
})

test('批量动作保留旧索引，失败后不重试且默认停止', async t => {
  const forward = []
  const tools = fixture(t, async (method, tabId, params) => {
    forward.push({ method, tabId, params })
    return { success: false, error: '元素不存在' }
  })
  const actions = [
    { method: 'Extension.click', params: { index: 3 } },
    { method: 'Extension.input', params: { index: 4, text: 'a' } },
  ]
  const result = await tools.handle('Extension.batch', 4, { actions })
  assert.deepEqual(forward, [{ method: 'Extension.click', tabId: 4, params: { index: 3 } }])
  assert.equal(result.stoppedAt, 0)
  assert.equal(result.success, false)
})

test('递归批量在写入前被拒绝，页面观察步骤通过同一派发接口', async t => {
  const calls = []
  const tools = fixture(t, async (method, tabId, params) => {
    calls.push(method)
    if (method === 'Extension.snapshot') return tools.handle(method, tabId, params)
    return { success: true }
  })
  await assert.rejects(tools.handle('Extension.batch', 1, {
    actions: [{ method: 'Extension.click' }, { method: 'Extension.batch' }],
  }), { code: 'INVALID_PARAMS' })
  assert.deepEqual(calls, [])
  const result = await tools.handle('Extension.batch', 1, {
    actions: [{ method: 'Extension.click', params: { index: 1 } }, { method: 'Extension.snapshot' }],
  })
  assert.deepEqual(calls, ['Extension.click', 'Extension.snapshot'])
  assert.equal(result.success, true)
  assert.deepEqual(result.results[1].result.elements, [])
})

test('写操作超时只报告结果未知并停止后续步骤', async t => {
  const calls = []
  const tools = fixture(t, method => {
    calls.push(method)
    return new Promise(() => {})
  })
  const actions = [{ method: 'Extension.click' }, { method: 'Extension.input' }]
  const result = await tools.handle('Extension.batch', 4, { actions, timeoutMs: 10, continueOnError: true })
  assert.deepEqual(calls, ['Extension.click'])
  assert.equal(result.code, 'TIMEOUT')
  assert.equal(result.results[0].indeterminate, true)
})

test('动作只发一次，观察结果同时报告验证失败和页面变化', async t => {
  const calls = []
  const tools = fixture(t)
  const button = tools.element('button', '提交', { id: 'submit' })
  tools.load([button])
  const result = await tools.handle('Extension.actAndObserve', 1, {
    action: { method: 'Extension.click', params: { index: 1 } },
    waitFor: { selector: '#missing', timeoutMs: 5 },
  }, { dispatchAction: async (method, params) => {
    calls.push([method, params])
    button.textContent = button.innerText = '已提交'
    return { success: true }
  } })
  assert.equal(result.action.success, true)
  assert.equal(result.success, false)
  assert.equal(result.verification.code, 'TIMEOUT')
  assert.deepEqual(result.observation.changed.map(node => node.name), ['已提交'])
  assert.deepEqual(calls, [['Extension.click', { index: 1 }]])
})
