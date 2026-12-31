import assert from 'node:assert/strict'
import test from 'node:test'
import { createTaskRegistry } from '../extension/lib/cdp/tasks.js'
import { createTargetOps } from '../extension/lib/cdp/commands/target-ops.js'

const pageUrl = 'https://example.test/reports?year=2026#summary'

function registry() {
  const tasks = createTaskRegistry()
  tasks.register({ taskId: 'reports', title: '报表' })
  tasks.register({ taskId: 'orders' })
  return tasks
}

test('一个标签只能归属一个任务，释放时保留其他任务及其标签', () => {
  const tasks = registry()
  const first = tasks.bind({ taskId: 'reports', tabId: 10, url: pageUrl })
  tasks.bind({ taskId: 'orders', tabId: 12, url: pageUrl })
  assert.throws(() => tasks.bind({ taskId: 'orders', tabId: 10, url: pageUrl }), /TASK_TAB_CONFLICT/)
  assert.throws(() => tasks.assertAccess({ tabId: 10 }), /TASK_TAB_CONFLICT/)
  assert.deepEqual(tasks.list()[0], {
    taskId: 'reports', title: '报表', tabIds: [10], tabs: [first],
  })
  assert.deepEqual(tasks.release({ taskId: 'reports' }), { taskId: 'reports', tabIds: [10] })
  assert.equal(tasks.ownerOf(10), null)
  assert.equal(tasks.ownerOf(12), 'orders')
})

test('人工接管和交还使已排队的旧 epoch 失效', () => {
  const tasks = registry()
  const initial = tasks.bind({ taskId: 'reports', tabId: 10, url: pageUrl })
  const paused = tasks.takeOver(10)
  assert.throws(() => tasks.assertAccess(paused), /TASK_PAUSED/)
  const resumed = tasks.resume(10, pageUrl)
  assert.throws(() => tasks.assertAccess(initial), /TASK_EPOCH_MISMATCH/)
  assert.throws(() => tasks.assertAccess({ taskId: 'reports', tabId: 10 }), /TASK_EPOCH_MISMATCH/)
  assert.equal(tasks.assertAccess(resumed).paused, false)
})

test('同源导航保持 epoch，跨源目的地和已跳转的页面均受保护', () => {
  const tasks = registry()
  const binding = tasks.bind({ taskId: 'reports', tabId: 10, url: pageUrl })
  assert.equal(tasks.observeUrl(10, 'https://example.test/another').epoch, binding.epoch)
  assert.throws(() => tasks.assertAccess({ ...binding, navigateUrl: 'http://example.test/' }), /TASK_CROSS_ORIGIN/)
  assert.throws(() => tasks.assertAccess({ ...binding, navigateUrl: 'https://example.test:8443/', allowCrossOrigin: true }), /TASK_CROSS_ORIGIN/)
  const paused = tasks.observeUrl(10, 'https://other.test/')
  assert.equal(paused.paused, true)
  assert.equal(tasks.observeUrl(10, pageUrl).epoch, paused.epoch)
  assert.equal(tasks.resume(10, 'https://other.test/').origin, 'https://other.test')
})

test('释放后重绑使用新 epoch，并且关闭标签会清除归属', () => {
  const tasks = registry()
  const original = tasks.bind({ taskId: 'reports', tabId: 10, url: pageUrl })
  tasks.release({ taskId: 'reports', tabId: 10 })
  const rebound = tasks.bind({ taskId: 'reports', tabId: 10, url: pageUrl })
  assert.notEqual(rebound.epoch, original.epoch)
  tasks.removeTab(10)
  assert.deepEqual(tasks.list()[0].tabIds, [])
})

test('服务工作线程重启保留归属并暂停旧凭据', async () => {
  const data = {}
  const storage = {
    async get(key) { return { [key]: data[key] } },
    async set(changes) { Object.assign(data, structuredClone(changes)) },
  }
  const original = createTaskRegistry({ storage })
  await original.ready
  original.register({ taskId: 'reports' })
  const old = original.bind({ taskId: 'reports', tabId: 10, url: pageUrl })
  await original.flush()

  const restored = createTaskRegistry({ storage })
  await restored.ready
  assert.equal(restored.ownerOf(10), 'reports')
  const resumed = restored.resume(10, pageUrl)
  assert.notEqual(resumed.epoch, old.epoch)
  assert.throws(() => restored.assertAccess(old), /TASK_EPOCH_MISMATCH/)
})

function targetFixture(t, tasks) {
  const tabs = new Map([
    [10, { id: 10, url: pageUrl }],
    [11, { id: 11, url: 'https://example.test/another' }],
  ])
  const originalChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome')
  t.after(() => originalChrome ? Object.defineProperty(globalThis, 'chrome', originalChrome) : delete globalThis.chrome)
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: {
    tabs: {
      async get(id) { return tabs.get(id) },
      async query() { return [...tabs.values()] },
      async create({ url }) {
        const id = 20 + tabs.size
        const tab = { id, url }
        tabs.set(id, tab)
        return tab
      },
      async remove(id) { tabs.delete(id) },
    },
  } })
  const agentTabs = new Map([[10, true], [11, true]])
  const ops = createTargetOps({
    agentTabs, retainedTabCount: 0,
    entries: () => tabs.entries(),
    isAgent: (id) => agentTabs.has(id),
    isControlled: (id) => agentTabs.has(id),
    isAllowed: () => false,
    isCancelled: () => false,
    isRetained: () => false,
    countControlledTabs: () => agentTabs.size,
    getLastOperationTime: (id) => id,
    getByTargetId: (id) => Number(id.slice(7)),
    async attach(id) { return { targetId: `target-${id}`, sessionId: `session-${id}` } },
    markAgent(id) { agentTabs.set(id, true) },
    deleteAgent(id) { agentTabs.delete(id) },
    async addToAgentGroup() {},
  }, tasks)
  return { ops, tabs }
}

test('默认精确复用包含路径、查询及片段，显式 hostname 策略仍可用', async (t) => {
  const { ops } = targetFixture(t, registry())
  assert.equal((await ops.cdpCreateTarget({ url: pageUrl })).tabId, 10)
  assert.equal((await ops.cdpCreateTarget({ url: pageUrl, reusePolicy: 'hostname' })).tabId, 11)
  const differentFragment = await ops.cdpCreateTarget({ url: 'https://example.test/reports?year=2026#detail' })
  assert.equal(differentFragment.reused, undefined)
  assert.notEqual(differentFragment.tabId, 10)
})

test('另一个任务的精确匹配不可复用或通过批量关闭影响', async (t) => {
  const tasks = registry()
  tasks.bind({ taskId: 'reports', tabId: 10, url: pageUrl })
  const { ops, tabs } = targetFixture(t, tasks)
  const newTab = await ops.cdpCreateTarget({ url: pageUrl }, { taskId: 'orders' })
  assert.notEqual(newTab.tabId, 10)
  assert.equal(tasks.ownerOf(newTab.tabId), 'orders')
  await ops.cdpCloseAllAgentTabs({ taskId: 'orders', epoch: newTab.epoch })
  assert.equal(tabs.has(10), true)
  assert.equal(tabs.has(11), true)
  assert.equal(tabs.has(newTab.tabId), false)
})

test('新建任务标签首次导航未提交前允许同源 pendingUrl 激活，仍拦截跨源与空目标', async (t) => {
  const tasks = registry()
  const binding = tasks.bind({ taskId: 'reports', tabId: 10, url: pageUrl })
  const { ops, tabs } = targetFixture(t, tasks)
  globalThis.chrome.tabs.update = async () => {}
  globalThis.chrome.windows = { update: async () => {} }

  // url 为空字符串 + 同源 pendingUrl -> 允许激活
  tabs.set(10, { id: 10, url: '', pendingUrl: pageUrl, windowId: 1 })
  await ops.cdpActivateTarget({ targetId: 'target-10' }, 10, binding)

  // url 为 about:blank + 同源 pendingUrl -> 允许激活
  tabs.set(10, { id: 10, url: 'about:blank', pendingUrl: pageUrl, windowId: 1 })
  await ops.cdpActivateTarget({ targetId: 'target-10' }, 10, binding)

  // url 为 about:blank + 跨源 pendingUrl -> 拦截
  tabs.set(10, { id: 10, url: 'about:blank', pendingUrl: 'https://evil.test/', windowId: 1 })
  await assert.rejects(() => ops.cdpActivateTarget({ targetId: 'target-10' }, 10, binding), /TASK_CROSS_ORIGIN/)

  // url 为 about:blank + 无 pendingUrl -> 拦截
  tabs.set(10, { id: 10, url: 'about:blank', windowId: 1 })
  await assert.rejects(() => ops.cdpActivateTarget({ targetId: 'target-10' }, 10, binding), /TASK_CROSS_ORIGIN/)
})
