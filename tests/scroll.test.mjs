import assert from 'node:assert/strict'
import test from 'node:test'
import { extScroll } from '../extension/lib/content_script/scroll.js'

function fixture(t) {
  const root = { clientHeight: 600, scrollHeight: 600 }
  const panel = {
    tagName: 'DIV', clientHeight: 400, scrollHeight: 1000,
    scrollTop: 0, scrollLeft: 0,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 500, bottom: 400 }),
    scrollTo({ top, left }) { this.scrollTop = Math.max(0, top); this.scrollLeft = left },
  }
  const globals = {
    chrome: { scripting: { executeScript: async ({ func, args }) => [{ result: func(...args) }] } },
    document: { scrollingElement: root, documentElement: root, querySelectorAll: () => [panel] },
    window: { innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0, scrollTo() {} },
    getComputedStyle: () => ({ overflowY: 'auto' }),
  }
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true })
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key])
  }
  return panel
}

test('窗口不可滚动时自动选择可见的内层容器', async t => {
  const panel = fixture(t)
  const result = await extScroll(1, { amount: 100 })
  assert.equal(panel.scrollTop, 100)
  assert.equal(result.pixelsAbove, 100)
  assert.equal(result.atTop, false)
})

test('到达边界无位移时返回明确警告', async t => {
  fixture(t)
  const result = await extScroll(1, { direction: 'up' })
  assert.equal(result.warning, 'noScrollOccurred')
})
