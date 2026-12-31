import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = new URL('../cli/pilot-cli.mjs', import.meta.url)
const { WebSocket } = createRequire(entry)('ws')
const token = 'node-bridge-test-token'
const origin = `chrome-extension://${'a'.repeat(32)}`
const page = 'https://example.test/'
const sessionId = 'pilot-tab-1-7'
const targetId = 'vtab-7'

async function startBridge(t, env = {}) {
  const child = spawn(process.execPath, [fileURLToPath(entry), 'serve', '--port', '0', '--host', '127.0.0.1', '--token', token], {
    env: { ...process.env, BRIDGE_MULTI_INSTANCE: '0', BRIDGE_SCREENCAST: '0', REQUEST_TIMEOUT_MS: '1000', ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const clients = new Set()
  t.after(async () => {
    for (const ws of clients) ws.terminate()
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
  })
  let base
  const lines = createInterface({ input: child.stderr })
  for await (const line of lines) {
    const match = /relay listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line)
    if (!match) continue
    base = match[1]
    break
  }
  child.stderr.resume()
  assert.ok(base, 'Bridge 应发布实际端口')

  function request(path, payload, credential = token, options = {}) {
    const headers = credential ? { 'X-Bridge-Token': credential } : {}
    if (payload !== undefined) headers['Content-Type'] = 'application/json'
    return fetch(base + path, {
      method: payload === undefined ? 'GET' : 'POST',
      body: payload === undefined ? undefined : JSON.stringify(payload),
      ...options,
      headers: { ...headers, ...options.headers },
    })
  }

  async function connect({ instanceId, capabilities = [], autoReply, extensionOrigin = origin } = {}) {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/extension', { origin: extensionOrigin })
    const queue = []
    const waiters = []
    ws.on('message', (data) => {
      const message = JSON.parse(data)
      if (message.method === 'ping') {
        ws.send(JSON.stringify({ method: 'pong' }))
        return
      }
      if (message.method === 'forwardCDPCommand') autoReply?.(message, ws)
      const waiter = waiters.shift()
      if (waiter) waiter(message)
      else queue.push(message)
    })
    clients.add(ws)
    await once(ws, 'open')
    function send(data) { ws.send(JSON.stringify(data)) }
    function next() { return queue.length ? Promise.resolve(queue.shift()) : new Promise(resolve => waiters.push(resolve)) }
    async function barrier() {
      send({ method: 'ping' })
      for (;;) if ((await next()).method === 'pong') return
    }
    if (instanceId) send({ method: 'extensionHello', params: { instanceId, capabilities } })
    await barrier()
    return { ws, send, next, barrier }
  }
  return { request, connect }
}

function event(client, method, params = {}, scope = { sessionId, targetId, tabId: 7, taskId: 'task-a', url: page }) {
  client.send({ method: 'forwardCDPEvent', params: { ...scope, method, params } })
}

async function stream(response) {
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /application\/x-ndjson/)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  return {
    async next() {
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline !== -1) {
          const line = JSON.parse(buffer.slice(0, newline))
          buffer = buffer.slice(newline + 1)
          return line
        }
        const { done, value } = await reader.read()
        if (done) return null
        buffer += decoder.decode(value, { stream: true })
      }
    },
    cancel: () => reader.cancel(),
  }
}

function respond(message, ws, result = {}) {
  ws.send(JSON.stringify({ id: message.id, result }))
}

const options = { timeout: 8_000 }

test('旧 health/CDP wire 保持，HTTP 鉴权覆盖事件、实例和预览', options, async (t) => {
  const bridge = await startBridge(t)
  const initial = await (await bridge.request('/health')).json()
  assert.equal(initial.extensionConnected, false)
  assert.deepEqual(Object.keys(initial).sort(), ['extensionConnected', 'ok', 'timestamp'])
  for (const [path, body] of [['/health'], ['/instances'], ['/cdp', {}], ['/events/subscribe', {}], ['/events/wait', {}], ['/screencast/start', {}], ['/screencast/stream', {}], ['/screencast/stop', {}]]) {
    assert.equal((await bridge.request(path, body, 'wrong')).status, 401, path)
  }
  assert.equal((await bridge.request(`/instances?token=${token}`, undefined, '')).status, 401)
  assert.equal((await bridge.request('/health', undefined, token, { headers: { Origin: 'https://example.test' } })).status, 403)
  const extension = await bridge.connect()
  const pending = bridge.request('/cdp', { method: 'Runtime.enable', sessionId })
  const command = await extension.next()
  assert.equal(command.method, 'forwardCDPCommand')
  assert.deepEqual(command.params, { method: 'Runtime.enable', params: {}, sessionId })
  respond(command, extension.ws, { accepted: true })
  assert.deepEqual(await (await pending).json(), { ok: true, result: { accepted: true } })
})

test('请求关联、任务和 epoch 透传，状态只公开汇总计数', options, async (t) => {
  const bridge = await startBridge(t)
  const extension = await bridge.connect()
  const pending = bridge.request('/cdp', { method: 'Task.bind', taskId: 'task-a', epoch: 3, requestId: 'request-7', params: { tabId: 7 } })
  const command = await extension.next()
  assert.deepEqual(command.params, { method: 'Task.bind', params: { tabId: 7, epoch: 3 }, taskId: 'task-a', epoch: 3, requestId: 'request-7' })
  respond(command, extension.ws)
  const response = await pending
  assert.equal(response.headers.get('x-request-id'), 'request-7')
  assert.match(response.headers.get('server-timing'), /cdp;dur=\d/)
  const status = await (await bridge.request('/instances')).json()
  assert.equal(status.instances[0].pendingCommands, 0)
  assert.equal(status.instances[0].commands.ok, 1)
  assert.doesNotMatch(JSON.stringify(status), /request-7|task-a|node-bridge-test-token/)
})

test('任务错误码经响应头返回并保持旧 CDP 错误正文', options, async (t) => {
  const bridge = await startBridge(t)
  const extension = await bridge.connect()
  const pending = bridge.request('/cdp', { method: 'Extension.snapshot', taskId: 'task-a', sessionId, epoch: 3 })
  const command = await extension.next()
  extension.send({ id: command.id, error: '任务已暂停', errorCode: 'TASK_PAUSED' })
  const response = await pending
  assert.equal(response.status, 504)
  assert.equal(response.headers.get('x-bridge-error-code'), 'TASK_PAUSED')
  assert.deepEqual(await response.json(), { ok: false, error: '任务已暂停' })
})

test('订阅按任务、标签及事件名联合过滤，回放按游标且去重', options, async (t) => {
  const bridge = await startBridge(t)
  const extension = await bridge.connect()
  const filter = { taskId: 'task-a', tabId: 7, methods: ['Page.loadEventFired'] }
  const records = await stream(await bridge.request('/events/subscribe', filter))
  const ready = await records.next()
  assert.equal(ready.type, 'ready')
  event(extension, 'Page.loadEventFired', { wrong: 1 }, { sessionId, tabId: 7, taskId: 'task-b', url: page })
  event(extension, 'Page.loadEventFired', { wrong: 2 }, { sessionId, tabId: 8, taskId: 'task-a', url: page })
  event(extension, 'Page.domContentEventFired')
  const scope = { sessionId, tabId: 7, taskId: 'task-a', url: page, eventId: 'source-1' }
  event(extension, 'Page.loadEventFired', { timestamp: 1 }, scope)
  event(extension, 'Page.loadEventFired', { timestamp: 1 }, scope)
  event(extension, 'Page.loadEventFired', { timestamp: 2 }, { ...scope, eventId: 'source-2' })
  assert.equal((await records.next()).params.timestamp, 1)
  const second = await records.next()
  assert.equal(second.params.timestamp, 2)
  const replay = await (await bridge.request('/events/wait', { ...filter, since: ready.cursor })).json()
  assert.equal(replay.event.params.timestamp, 1)
  const drained = await (await bridge.request('/events/wait', { ...filter, since: second.cursor, timeoutMs: 20 })).json()
  assert.equal(drained.event, null)
  assert.equal(drained.reason, 'timeout')
  await records.cancel()
})

test('旧事件归一化后只转发已知 HTTPS 标签，未知和降级页面均隔离', options, async (t) => {
  const bridge = await startBridge(t)
  const extension = await bridge.connect()
  assert.equal((await bridge.request('/events/wait', {})).status, 400)
  const records = await stream(await bridge.request('/events/subscribe', { sessionId, methods: ['Page.loadEventFired'] }))
  await records.next()
  event(extension, 'Page.loadEventFired', { denied: 'unknown' }, { sessionId })
  event(extension, 'Extension.tabDiscovered', { sessionId, targetInfo: { targetId, url: page } }, {})
  event(extension, 'Page.loadEventFired', { timestamp: 1 }, { sessionId })
  event(extension, 'Extension.tabUpdated', { sessionId, targetInfo: { targetId, url: 'http://example.test/' } }, {})
  event(extension, 'Page.loadEventFired', { denied: 'http' }, { sessionId })
  event(extension, 'Extension.tabUpdated', { sessionId, targetInfo: { targetId, url: page } }, {})
  event(extension, 'Page.loadEventFired', { timestamp: 2 }, { sessionId })
  assert.equal((await records.next()).params.timestamp, 1)
  assert.equal((await records.next()).params.timestamp, 2)
  await records.cancel()
})

test('断线终止流和命令，重连拒绝旧游标', options, async (t) => {
  const bridge = await startBridge(t)
  const extension = await bridge.connect({ instanceId: 'stable-browser' })
  const records = await stream(await bridge.request('/events/subscribe', { sessionId }))
  const ready = await records.next()
  const pending = bridge.request('/cdp', { method: 'Runtime.enable', sessionId })
  await extension.next()
  extension.ws.close()
  assert.equal((await records.next()).reason, 'extension_disconnected')
  assert.equal((await pending).status, 504)
  await bridge.connect({ instanceId: 'stable-browser' })
  assert.equal((await bridge.request('/events/wait', { sessionId, since: ready.cursor })).status, 409)
})

test('回放按容量淘汰，过期游标显式报错', options, async (t) => {
  const bridge = await startBridge(t)
  const extension = await bridge.connect()
  const records = await stream(await bridge.request('/events/subscribe', { sessionId }))
  const ready = await records.next()
  await records.cancel()
  for (let index = 0; index < 300; index++) event(extension, 'Page.loadEventFired', { index })
  await extension.barrier()
  const response = await bridge.request('/events/wait', { sessionId, since: ready.cursor })
  assert.equal(response.status, 409)
  assert.equal((await response.json()).code, 'cursor_expired')
})

test('多实例路由拒绝歧义并隔离错发响应、同名 session 和实例替换', options, async (t) => {
  const bridge = await startBridge(t, { BRIDGE_MULTI_INSTANCE: '1' })
  const a = await bridge.connect({ instanceId: 'browser-a' })
  const b = await bridge.connect({ instanceId: 'browser-b' })
  assert.equal((await bridge.request('/cdp', { method: 'Runtime.enable' })).status, 409)
  const status = await (await bridge.request('/instances')).json()
  assert.deepEqual(status.instances.map(item => item.instanceId).sort(), ['browser-a', 'browser-b'])
  const pending = bridge.request('/cdp', { instanceId: 'browser-a', method: 'Runtime.enable', sessionId })
  const command = await a.next()
  respond(command, b.ws, { wrong: true })
  await b.barrier()
  respond(command, a.ws, { right: true })
  assert.deepEqual((await (await pending).json()).result, { right: true })
  const records = await stream(await bridge.request('/events/subscribe', { instanceId: 'browser-a', sessionId }))
  await records.next()
  event(b, 'Page.loadEventFired', { wrong: true })
  event(a, 'Page.loadEventFired', { right: true })
  assert.deepEqual((await records.next()).params, { right: true })
  await bridge.connect({ instanceId: 'browser-a' })
  assert.equal((await records.next()).reason, 'extension_disconnected')
  assert.equal((await (await bridge.request('/instances')).json()).instances.length, 2)
  for (let index = 0; index < 6; index++) await bridge.connect({ instanceId: `browser-extra-${index}` })
  const last = await bridge.connect({ instanceId: 'browser-a' })
  const replaced = bridge.request('/cdp', { instanceId: 'browser-a', method: 'Runtime.enable', sessionId })
  respond(await last.next(), last.ws, { reached: true })
  assert.deepEqual((await (await replaced).json()).result, { reached: true })
  assert.equal((await (await bridge.request('/instances')).json()).instances.length, 8)
})

test('Screencast 默认关闭，启用时要求实例广告能力并绑定任务与租约', options, async (t) => {
  const bridge = await startBridge(t)
  await bridge.connect()
  assert.equal((await bridge.request('/screencast/start', { taskId: 'task-a', sessionId })).status, 403)
})

test('预览流限帧，忽略错任务和重复帧，释放走专用停止命令', options, async (t) => {
  const bridge = await startBridge(t, { BRIDGE_SCREENCAST: '1' })
  const extension = await bridge.connect({ instanceId: 'browser-a', capabilities: ['screencast'] })
  assert.equal((await bridge.request('/screencast/start', { taskId: 'task-a', sessionId })).status, 400)
  const pending = bridge.request('/screencast/start', { taskId: 'task-a', sessionId, epoch: 3, maxFps: 1 })
  const start = await extension.next()
  assert.equal(start.params.method, 'Extension.startScreencast')
  assert.equal(start.params.taskId, 'task-a')
  assert.equal(start.params.sessionId, sessionId)
  const { previewId } = start.params.params
  respond(start, extension.ws, { previewId })
  assert.equal((await (await pending).json()).previewId, previewId)
  assert.equal((await bridge.request('/screencast/stream', { taskId: 'wrong', previewId })).status, 404)
  const records = await stream(await bridge.request('/screencast/stream', { taskId: 'task-a', previewId }))
  assert.equal((await records.next()).type, 'ready')
  assert.equal((await bridge.request('/screencast/stream', { taskId: 'task-a', previewId })).status, 409)
  const scope = { sessionId, taskId: 'task-a', url: page, previewId, epoch: 3 }
  event(extension, 'Page.screencastFrame', { data: 'd3Jvbmc=', sessionId: 1 }, { ...scope, taskId: 'wrong' })
  event(extension, 'Page.screencastFrame', { data: 'YQ==', sessionId: 1 }, scope)
  event(extension, 'Page.screencastFrame', { data: 'Yg==', sessionId: 2 }, scope)
  assert.equal((await records.next()).data, 'YQ==')
  event(extension, 'Relay.taskPaused', {}, { sessionId, taskId: 'task-a', url: page })
  assert.equal((await records.next()).reason, 'task_paused')
  const stop = await extension.next()
  assert.equal(stop.params.method, 'Extension.stopScreencast')
  assert.equal(stop.params.params.previewId, previewId)
  respond(stop, extension.ws)
})

test('任务结束事件可等待且只携带任务控制元数据', options, async (t) => {
  const bridge = await startBridge(t)
  const extension = await bridge.connect()
  const records = await stream(await bridge.request('/events/subscribe', { taskId: 'task-a' }))
  const ready = await records.next()
  event(extension, 'Page.screencastFrame', { data: 'YQ==', sessionId: 1 })
  event(extension, 'Relay.taskReleased', { tabIds: [7, 'invalid'], privateData: 'hidden' }, { taskId: 'task-a' })
  const result = await (await bridge.request('/events/wait', {
    taskId: 'task-a', since: ready.cursor, methods: ['Relay.taskReleased'],
  })).json()
  assert.equal(result.event.method, 'Relay.taskReleased')
  assert.deepEqual(result.event.params, { tabIds: [7] })
  assert.equal((await records.next()).method, 'Relay.taskReleased')
  await records.cancel()
})

test('命令超时释放队列，后续 CDP 仍可应答', options, async (t) => {
  const bridge = await startBridge(t, { REQUEST_TIMEOUT_MS: '100' })
  const extension = await bridge.connect()
  const timeout = bridge.request('/cdp', { method: 'Runtime.enable', sessionId })
  await extension.next()
  const response = await timeout
  assert.equal(response.status, 504)
  assert.equal(response.headers.get('x-bridge-error-code'), 'request_timeout')
  const next = bridge.request('/cdp', { method: 'Runtime.enable', sessionId })
  respond(await extension.next(), extension.ws, { reached: true })
  assert.deepEqual((await (await next).json()).result, { reached: true })
  const { instances } = await (await bridge.request('/instances')).json()
  assert.equal(instances[0].commands.timeout, 1)
  assert.equal(instances[0].pendingCommands, 0)
})

test('过大的控制请求被拒，实例状态仍可读', options, async (t) => {
  const bridge = await startBridge(t)
  const response = await bridge.request('/events/wait', { sessionId, oversized: 'x'.repeat(40 * 1024) })
  assert.equal(response.status, 413)
  assert.equal((await bridge.request('/instances')).status, 200)
})

test('预览到期时关闭流并发送停止命令', options, async (t) => {
  const bridge = await startBridge(t, { BRIDGE_SCREENCAST: '1' })
  const extension = await bridge.connect({
    instanceId: 'browser-a', capabilities: ['screencast'],
    autoReply: (message, ws) => respond(message, ws, { previewId: message.params.params.previewId }),
  })
  const { previewId } = await (await bridge.request('/screencast/start', {
    taskId: 'task-a', sessionId, epoch: 3, ttlMs: 1000,
  })).json()
  await extension.next()
  const records = await stream(await bridge.request('/screencast/stream', { taskId: 'task-a', previewId }))
  assert.equal((await records.next()).type, 'ready')
  assert.equal((await records.next()).reason, 'expired')
  const stop = await extension.next()
  assert.equal(stop.params.method, 'Extension.stopScreencast')
  assert.equal(stop.params.params.previewId, previewId)
})

test('预览客户端取消时释放扩展租约', options, async (t) => {
  const bridge = await startBridge(t, { BRIDGE_SCREENCAST: '1' })
  const extension = await bridge.connect({
    instanceId: 'browser-a', capabilities: ['screencast'],
    autoReply: (message, ws) => respond(message, ws, { previewId: message.params.params.previewId }),
  })
  const { previewId } = await (await bridge.request('/screencast/start', { taskId: 'task-a', sessionId, epoch: 3 })).json()
  await extension.next()
  const records = await stream(await bridge.request('/screencast/stream', { taskId: 'task-a', previewId }))
  await records.next()
  await records.cancel()
  const stop = await extension.next()
  assert.equal(stop.params.method, 'Extension.stopScreencast')
  assert.equal(stop.params.params.previewId, previewId)
})

test('POST /shutdown 拒绝错误令牌和浏览器 Origin，合法本机请求可优雅停服', options, async (t) => {
  const bridge = await startBridge(t)
  assert.equal((await bridge.request('/shutdown', {}, 'wrong')).status, 401)
  assert.equal((await bridge.request('/shutdown', {}, token, { headers: { Origin: origin } })).status, 403)
  assert.equal((await bridge.request('/shutdown', {}, token, { headers: { Origin: 'https://example.test' } })).status, 403)
  const okRes = await bridge.request('/shutdown', {}, token)
  assert.equal(okRes.status, 200)
  assert.deepEqual(await okRes.json(), { ok: true, stopping: true })
})
