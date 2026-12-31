import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

async function fixture(t) {
  const alarms = new Map()
  const local = { relayEnabled: true }
  const session = {}
  const sockets = []
  const notifications = []
  let now = Date.now()
  let reachable = true
  let attempts = 0
  const store = (data) => ({
    async get(keys) {
      return Object.fromEntries([keys].flat().map((key) => [key, data[key]]))
    },
    async set(changes) { Object.assign(data, structuredClone(changes)) },
  })
  class Socket {
    static CONNECTING = 0
    static OPEN = 1
    readyState = Socket.CONNECTING
    sent = []
    constructor() { sockets.push(this); queueMicrotask(() => { this.readyState = Socket.OPEN; this.onopen?.() }) }
    send(message) { this.sent.push(JSON.parse(message)) }
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
    receive(message) { this.onmessage?.({ data: JSON.stringify(message) }) }
  }
  function install(key, value) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key])
  }
  install('WebSocket', Socket)
  install('crypto', { randomUUID })
  install('fetch', async () => {
    attempts++
    if (!reachable) throw new Error('offline')
    return { ok: true }
  })
  install('chrome', {
    runtime: {}, action: { async setTitle() {} },
    storage: { local: store(local), session: store(session) },
    notifications: { create: (...args) => notifications.push(args) },
    alarms: {
      create(name, config) { alarms.set(name, config) },
      async clear(name) { return alarms.delete(name) },
    },
  })
  const originalNow = Date.now
  Date.now = () => now
  t.after(() => { Date.now = originalNow })
  let imports = 0
  return {
    async load() {
      return import(`../extension/lib/cdp/relay/connection.js?${t.name}-${++imports}`)
    },
    alarms, sockets, notifications,
    setReachable(value) { reachable = value },
    getAttempts: () => attempts,
    async fire(relay, name) {
      const scheduled = alarms.get(name)
      if (scheduled?.when) now = scheduled.when
      if (scheduled?.delayInMinutes) now += scheduled.delayInMinutes * 60_000
      if (!scheduled?.periodInMinutes) alarms.delete(name)
      relay.handleConnectionAlarm(name)
      await new Promise((resolve) => setImmediate(resolve))
    },
    advance(ms) { now += ms },
  }
}

test('重连预算跨服务工作线程恢复，用尽后触发页内状态回调而非系统通知', async (t) => {
  const env = await fixture(t)
  const notices = []
  env.setReachable(false)
  let relay = await env.load()
  relay.initRelay({ onNotice: (kind) => notices.push(kind) })
  await relay.initFromStorage()
  assert.equal(await relay.connectAndAttach(), false)
  await env.fire(relay, 'relayReconnect')
  relay = await env.load()
  relay.initRelay({ onNotice: (kind) => notices.push(kind) })
  await relay.initFromStorage()
  for (let count = 0; count < 7 && env.alarms.has('relayReconnect'); count++) {
    await env.fire(relay, 'relayReconnect')
  }
  assert.equal(env.getAttempts(), 6)
  assert.equal(relay.isReconnecting(), false)
  assert.deepEqual(notices, ['exhausted'])
  assert.equal(env.notifications.length, 0)
  await relay.connectAndAttach()
  await env.fire(relay, 'relayKeepAlive')
  assert.equal(env.getAttempts(), 6)

  // 服务恢复后通过 reconnectNow 一键重置预算并重新连接
  env.setReachable(true)
  assert.equal(await relay.reconnectNow(), true)
  assert.equal(relay.isRelayConnected(), true)
  assert.equal(env.notifications.length, 0)
})

test('响应只回到发起请求的 socket，并且重新连接发送同一扩展实例身份', async (t) => {
  const env = await fixture(t)
  const relay = await env.load()
  let finishOldRequest
  relay.initRelay({
    capabilities: ['screencast'],
    onMessage: () => new Promise((resolve) => { finishOldRequest = resolve }),
  })
  assert.equal(await relay.connectAndAttach(), true)
  const first = env.sockets[0]
  first.receive({ id: 1, method: 'forwardCDPCommand', params: { method: 'Task.list' } })
  await new Promise((resolve) => setImmediate(resolve))
  first.close()
  await new Promise((resolve) => setImmediate(resolve))
  await env.fire(relay, 'relayReconnect')
  const second = env.sockets[1]
  finishOldRequest({ stale: true })
  await new Promise((resolve) => setImmediate(resolve))

  const hello = first.sent.find((message) => message.method === 'extensionHello')
  assert.match(hello.params.instanceId, /^[0-9a-f-]{36}$/)
  assert.deepEqual(hello.params.capabilities, ['screencast'])
  assert.deepEqual(second.sent.find((message) => message.method === 'extensionHello'), hello)
  assert.equal(second.sent.some((message) => message.id === 1), false)
})

test('心跳超时释放连接并走一次断线生命周期', async (t) => {
  const env = await fixture(t)
  const relay = await env.load()
  const shutdown = []
  relay.initRelay({ onShutdown: (reason) => shutdown.push(reason) })
  await relay.connectAndAttach()
  await env.fire(relay, 'relayKeepAlive')
  assert.equal(env.sockets[0].sent.at(-1).method, 'ping')
  env.advance(90_000)
  await env.fire(relay, 'relayKeepAlive')
  assert.equal(relay.isRelayConnected(), false)
  assert.deepEqual(shutdown, ['connectionLost'])
  assert.equal(env.alarms.has('relayReconnect'), true)
})
