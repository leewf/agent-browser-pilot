import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createBridgeClient } from '../tools/lib/bridge-client.mjs'

const require = createRequire(new URL('../package.json', import.meta.url))
const { chromium } = require('playwright')
const extension = fileURLToPath(new URL('../extension/', import.meta.url))
const bridgeScript = fileURLToPath(new URL('../bridge/pilot-bridge.mjs', import.meta.url))

async function waitFor(check, description) {
  const deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(150)
  }
  throw new Error(`等待超时 ${description}`)
}

const pageHtml = `<!doctype html><meta charset=utf-8><style>button,input{margin:12px;min-width:110px;min-height:50px}</style>
<input id="query" aria-label="Query"><button id="go">Search</button><output id="result"></output>
<script>document.querySelector('button').onclick=()=>setTimeout(()=>{document.querySelector('output').textContent='Done '+document.querySelector('input').value},100)</script>`

test('real Chrome task ownership, stable refs, batch, diff and trusted task UI', { timeout: 90_000 }, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'relay-e2e-'))
  let browser
  let child
  const web = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(pageHtml)
  })
  web.listen(0, '127.0.0.1')
  await once(web, 'listening')
  t.after(async () => {
    try {
      await browser?.close()
    } finally {
      web.closeAllConnections()
      web.close()
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close')
        child.kill()
        await closed
      }
      await rm(profile, { recursive: true, force: true, maxRetries: 5 })
    }
  })

  child = spawn(process.execPath, [bridgeScript, '--host', '127.0.0.1', '--port', '0', '--token', 'test-e2e'], {
    env: { ...process.env, BRIDGE_MULTI_INSTANCE: '1', BRIDGE_SCREENCAST: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let bridgeOutput = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { bridgeOutput += chunk })
  await waitFor(() => /\[bridge\] relay listening on http:\/\/127\.0\.0\.1:(\d+)/.test(bridgeOutput), 'Bridge started')
  const port = Number(bridgeOutput.match(/127\.0\.0\.1:(\d+)/)[1])
  const bridge = createBridgeClient({ base: `http://127.0.0.1:${port}`, token: 'test-e2e' })

  const stagedExtension = join(profile, 'extension-under-test')
  await cp(extension, stagedExtension, { recursive: true })
  // onInstalled 会立即启动中继，必须在加载任何扩展代码之前隔离默认地址。
  const constants = join(stagedExtension, 'lib', 'constants.js')
  const source = await readFile(constants, 'utf8')
  const defaultPort = /^export const DEFAULT_CONTROL_PORT = \d+$/m
  assert.match(source, defaultPort)
  await writeFile(constants, source.replace(defaultPort, `export const DEFAULT_CONTROL_PORT = ${port - 2}`))

  browser = await chromium.launchPersistentContext(join(profile, 'browser'), {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${stagedExtension}`, `--load-extension=${stagedExtension}`],
  })
  const worker = browser.serviceWorkers().find(w => w.url().startsWith('chrome-extension:')) ||
    await browser.waitForEvent('serviceworker', { predicate: w => w.url().startsWith('chrome-extension:') })
  await waitFor(async () => (await bridge.call('/health')).extensionConnected, 'extension connected')

  const taskId = 'chrome-e2e'
  await bridge.cdp('Task.register', { title: 'Chrome test' }, { taskId })
  const origin = `http://127.0.0.1:${web.address().port}`
  const first = await bridge.cdp('Target.createTarget', { url: `${origin}/first`, reusePolicy: 'never' }, { taskId })
  assert.ok(first.epoch > 0 && first.targetId)
  const run = (method, params = {}, epoch = first.epoch) => bridge.cdp(method, { ...params, tabId: first.tabId, epoch }, { taskId })
  assert.equal((await run('Extension.waitFor', { selector: '#query', state: 'visible' })).success, true)

  const samePage = await bridge.cdp('Target.createTarget', { url: `${origin}/first`, epoch: first.epoch }, { taskId })
  assert.equal(samePage.reused, true)
  assert.equal(samePage.tabId, first.tabId)
  const otherPage = await bridge.cdp('Target.createTarget', { url: `${origin}/other` }, { taskId })
  assert.notEqual(otherPage.tabId, first.tabId)
  assert.equal((await bridge.cdp('Target.closeTarget', { tabId: otherPage.tabId, epoch: otherPage.epoch }, { taskId })).success, true)

  const otherTask = { taskId: 'independent-task' }
  await bridge.cdp('Task.register', {}, otherTask)
  await assert.rejects(bridge.cdp('Extension.snapshot', { tabId: first.tabId, epoch: first.epoch }, otherTask), /TASK_TAB_CONFLICT/)
  await bridge.cdp('Task.release', {}, otherTask)
  await assert.rejects(run('Page.navigate', { url: `http://localhost:${web.address().port}/cross-origin` }), /TASK_CROSS_ORIGIN/)
  const a = await run('Extension.snapshot', { selector: 'body', maxElements: 25 })
  const input = a.elements.find(item => item.name === 'Query')
  const button = a.elements.find(item => item.name === 'Search')
  assert.ok(input?.ref && button?.ref)
  const batchStarted = performance.now()
  const batch = await run('Extension.batch', { actions: [
    { method: 'Extension.input', params: { ref: input.ref, text: 'relay' } },
    { method: 'Extension.click', params: { ref: button.ref } },
    { method: 'Extension.waitFor', params: { selector: '#result', state: 'text', text: 'Done relay' } },
  ] })
  assert.equal(batch.success, true, JSON.stringify(batch))
  t.diagnostic(`input+click+wait: 1 HTTP request, ${Math.round(performance.now() - batchStarted)} ms`)
  const diff = await run('Extension.snapshotDiff', { snapshotId: a.snapshotId })
  assert.equal(diff.reset, false)
  t.diagnostic(`snapshot: ${Buffer.byteLength(JSON.stringify(a))} bytes; diff: ${Buffer.byteLength(JSON.stringify(diff))} bytes`)
  const screenshot = await run('Extension.captureRegion', { ref: button.ref })
  assert.ok(screenshot.data && screenshot.width > 0)

  const panel = await browser.newPage()
  await panel.goto(new URL('pages/panel.html', worker.url()).href)
  const sendUi = (action) => panel.evaluate(({ action, taskId }) => chrome.runtime.sendMessage({ type: 'relayTaskUi', action, taskId }), { action, taskId })
  assert.equal((await sendUi('takeover')).ok, true)
  await assert.rejects(run('Extension.snapshot'), /TASK_PAUSED/)
  assert.equal((await sendUi('resume')).ok, true)
  await assert.rejects(run('Extension.snapshot'), /TASK_EPOCH_MISMATCH/)
  const { tabs } = (await bridge.cdp('Task.list')).find(task => task.taskId === taskId)
  assert.equal((await run('Extension.snapshot', {}, tabs[0].epoch)).documentId, a.documentId)
  assert.equal((await sendUi('stop')).ok, true)
  assert.equal((await bridge.cdp('Task.list')).length, 0)
})
