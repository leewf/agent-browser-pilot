import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HudPauseController,
  describeCdpAction,
  formatAuthHost,
  formatConnectionNotice,
  registerHudListener,
} from '../extension/lib/content_script/hud-bridge.js'

test('describeCdpAction 输出纯业务中文描述且不泄露技术术语', () => {
  const techLeakRe = /快照|语义|无障碍|可交互元素|框架树|网络空闲|虚拟光标|脚本|Extension\.|DOM\.|Runtime\.|ax\d+|e\d+|\.el-/
  const cases = [
    ['Extension.click', { ref: 'e12', selector: '.el-button' }, '正在点击页面'],
    ['Extension.click', { axRef: 'ax20' }, '正在点击页面'],
    ['Extension.input', {}, '正在输入内容'],
    ['Extension.pressKey', { key: 'Enter' }, '正在按键操作'],
    ['Extension.scroll', { direction: 'down' }, '正在向下浏览'],
    ['Extension.scroll', { direction: 'up' }, '正在向上浏览'],
    ['Extension.moveMouse', { ref: 'e3' }, '正在定位目标'],
    ['Extension.waitForSelector', { selector: '.el-dialog' }, '正在等待内容加载'],
    ['Extension.waitForNetworkIdle', {}, '正在等待页面加载'],
    ['Extension.snapshot', {}, '正在查看页面内容'],
    ['Extension.axSnapshot', {}, '正在查看页面内容'],
    ['Extension.snapshotDiff', {}, '正在检查页面变化'],
    ['Extension.markElements', {}, '正在识别页面按钮'],
    ['Extension.getFrames', {}, '正在查看页面区域'],
    ['Extension.extractContent', {}, '正在读取页面信息'],
    ['Extension.findKeyword', { keyword: '账单' }, '正在查找页面内容'],
    ['Extension.actAndObserve', {}, '正在操作并确认结果'],
    ['Extension.batch', {}, '正在连续处理操作'],
    ['Page.navigate', { url: 'https://example.com/list' }, '正在打开 example.com'],
    ['Page.navigate', { url: 'invalid-url' }, '正在打开页面'],
    ['Runtime.evaluate', { expression: '1+1' }, '正在处理页面信息'],
    ['DOM.getDocument', {}, '正在处理页面'],
  ]
  for (const [method, params, expected] of cases) {
    const actual = describeCdpAction(method, params)
    assert.equal(actual, expected, `${method} 文案不匹配`)
    assert.doesNotMatch(actual, techLeakRe, `${method} 泄露技术术语: ${actual}`)
  }
})

test('HudPauseController 支持暂停挂起、恢复放行与撤销取消', async () => {
  const ctrl = new HudPauseController()
  assert.equal(await ctrl.waitIfPaused(1, 200), false)

  ctrl.pause(1)
  assert.equal(ctrl.isPaused(1), true)

  let resumed = false
  const waiter = ctrl.waitIfPaused(1, 2000).then((v) => {
    resumed = v
    return v
  })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(resumed, false)
  ctrl.resume(1)
  assert.equal(await waiter, true)
  assert.equal(ctrl.isPaused(1), false)

  ctrl.pause(2)
  const cancelWaiter = ctrl.waitIfPaused(2, 2000)
  ctrl.cancel(2, 'user revoked')
  await assert.rejects(cancelWaiter, /TAB_PAUSED_CANCELLED/)
  assert.equal(ctrl.isPaused(2), false)
})

test('formatAuthHost 正确提取域名并回退标题', () => {
  assert.equal(formatAuthHost('https://testhub.zhuoyan-scm.com/bms/list', '拙燕仓'), 'testhub.zhuoyan-scm.com')
  assert.equal(formatAuthHost('invalid-url', '示例页面'), '示例页面')
  assert.equal(formatAuthHost('', '  默认标题  '), '默认标题')
  assert.equal(formatAuthHost('', ''), '')
})

test('registerHudListener 连接即推送常驻 standby，并正确联动 onPause/onResume/onRevoke', (t) => {
  const originalChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome')
  t.after(() => {
    if (originalChrome) Object.defineProperty(globalThis, 'chrome', originalChrome)
    else delete globalThis.chrome
  })

  let connectHandler = null
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      runtime: {
        onConnect: {
          addListener(fn) { connectHandler = fn },
        },
      },
    },
  })

  const events = []
  registerHudListener({
    onPause: (id) => events.push(['pause', id]),
    onResume: (id) => events.push(['resume', id]),
    onRevoke: (id) => events.push(['revoke', id]),
  })
  assert.equal(typeof connectHandler, 'function')

  const posted = []
  let messageHandler = null
  let disconnectHandler = null
  const mockPort = {
    name: 'pilot-hud',
    sender: { tab: { id: 88 } },
    postMessage(msg) { posted.push(msg) },
    disconnect() {},
    onMessage: { addListener(fn) { messageHandler = fn } },
    onDisconnect: { addListener(fn) { disconnectHandler = fn } },
  }

  connectHandler(mockPort)
  assert.equal(posted.length, 1)
  assert.deepEqual(posted[0], {
    type: 'hud:state',
    mode: 'standby',
    action: 'AI 控制中',
    meta: '',
  })

  messageHandler({ type: 'hudPause' })
  messageHandler({ type: 'hudResume' })
  messageHandler({ type: 'hudRevoke' })
  assert.deepEqual(events, [
    ['pause', 88],
    ['resume', 88],
    ['revoke', 88],
  ])
  disconnectHandler?.()
})

test('formatConnectionNotice 输出纯中文业务提示且不含英文/技术术语', () => {
  const leakRe = /Disconnected|Connection Failed|中继|桥接|bridge|WebSocket|CDP/i
  for (const kind of ['reconnecting', 'exhausted', 'connect_failed']) {
    const notice = formatConnectionNotice(kind)
    assert.equal(notice.kind, kind)
    assert.equal(notice.action, 'reconnect')
    assert.equal(notice.tone, 'warning')
    assert.ok(notice.title.length > 0 && notice.message.length > 0)
    assert.doesNotMatch(notice.title, leakRe)
    assert.doesNotMatch(notice.message, leakRe)
    assert.doesNotMatch(notice.actionLabel, leakRe)
    assert.doesNotMatch(notice.dismissLabel, leakRe)
  }
  assert.equal(formatConnectionNotice('exhausted').autoHideMs, 0)
  assert.ok(formatConnectionNotice('reconnecting').autoHideMs > 0)
})
