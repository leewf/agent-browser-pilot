import assert from 'node:assert/strict'
import test from 'node:test'
import { extMarkElements } from '../extension/lib/content_script/extension-ops.js'

function page(t) {
  const counts = { matches: 0, styles: 0, probes: 0, writes: 0 }
  const root = (...nodes) => ({ nodes, querySelectorAll: () => nodes })
  function button(textContent, left = 0, hits = 25) {
    const attrs = new Map()
    return {
      tagName: 'BUTTON', textContent, hits,
      matches() { counts.matches++; return true },
      getBoundingClientRect() {
        doc.current = this
        doc.samples = 0
        return { left, top: 0, right: left + 100, bottom: 100, width: 100, height: 100 }
      },
      getAttribute: key => attrs.get(key),
      setAttribute(key, value) { counts.writes++; attrs.set(key, value) },
    }
  }
  const doc = {
    ...root(),
    createTreeWalker(scope) {
      let i = 0
      return { nextNode: () => scope.nodes[i++] ?? null }
    },
    elementFromPoint() { counts.probes++; return this.samples++ < this.current.hits ? this.current : null },
  }
  const globals = {
    chrome: { scripting: { executeScript: async ({ func, args }) => [{ result: func(...args) }] } },
    document: doc, window: { innerWidth: 800, innerHeight: 600 }, location: { href: 'about:blank' },
    NodeFilter: { SHOW_ELEMENT: 1 }, getComputedStyle() { counts.styles++; return {} },
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key])
  }
  return { counts, button, root, load: (...nodes) => Object.assign(doc, root(...nodes)) }
}

test('达到上限即停止，保留开放 Shadow DOM 的标记顺序', async t => {
  const { counts, button, root, load } = page(t)
  const host = button('外层')
  host.shadowRoot = root(button('内层'), button('未访问'))
  host.shadowRoot.elementFromPoint = () => null
  load(host, button('尾部'))
  const { elements } = await extMarkElements(1, { maxElements: 2 })
  assert.deepEqual(elements.map(e => [e.idx, e.text]), [[1, '外层'], [2, '内层']])
  assert.equal(counts.matches, 2)
})

test('视口外元素跳过样式读取，重复标记不重复写入属性', async t => {
  const { counts, button, load } = page(t)
  load(button('屏外', 900), button('可见'))
  await extMarkElements(1)
  await extMarkElements(1)
  assert.equal(counts.styles, 2)
  assert.equal(counts.writes, 1)
})

test('25 点可见性采样在达到或无法达到 30% 时提前结束', async t => {
  const { counts, button, load } = page(t)
  load(button('遮挡', 0, 7), button('临界', 0, 8), button('可见'))
  const { elements } = await extMarkElements(1)
  assert.deepEqual(elements.map(e => e.text), ['临界', '可见'])
  assert.equal(counts.probes, 25 + 8 + 8)
})
