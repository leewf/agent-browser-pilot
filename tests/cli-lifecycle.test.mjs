import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const cliPath = fileURLToPath(new URL('../cli/pilot-cli.mjs', import.meta.url))
const exampleWorkflowDir = fileURLToPath(new URL('../examples/workflows', import.meta.url))
const { WebSocket } = createRequire(cliPath)('ws')

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = addr && typeof addr === 'object' ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function runCli(args, env = {}, timeout = 15_000) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args], {
      env: { ...process.env, ...env },
      timeout,
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || '',
    }
  }
}

test('CLI 生命周期：--no-auto-start 探测失败 → start 幂等拉起 → stop 优雅停服 → 业务命令自动拉起', { timeout: 30_000 }, async (t) => {
  const port = await findFreePort()
  const baseArgs = ['--host', '127.0.0.1', '--port', String(port)]
  const env = { PILOT_TOKEN: 'cli-lifecycle-test-token' }

  t.after(async () => {
    await runCli(['stop', ...baseArgs], env)
  })

  const coldHealth = await runCli(['--health', '--no-auto-start', ...baseArgs], env)
  assert.notEqual(coldHealth.code, 0)

  const started = await runCli(['start', ...baseArgs], env)
  assert.equal(started.code, 0, started.stderr)
  const startedJson = JSON.parse(started.stdout)
  assert.equal(startedJson.ok, true)
  assert.equal(startedJson.started, true)
  assert.equal(startedJson.alreadyRunning, false)

  const restart = await runCli(['start', ...baseArgs], env)
  assert.equal(restart.code, 0, restart.stderr)
  const restartJson = JSON.parse(restart.stdout)
  assert.equal(restartJson.ok, true)
  assert.equal(restartJson.started, false)
  assert.equal(restartJson.alreadyRunning, true)

  const stopped = await runCli(['stop', ...baseArgs], env)
  assert.equal(stopped.code, 0, stopped.stderr)
  assert.equal(JSON.parse(stopped.stdout).stopped, true)

  const stopAgain = await runCli(['stop', ...baseArgs], env)
  assert.equal(stopAgain.code, 0, stopAgain.stderr)
  assert.equal(JSON.parse(stopAgain.stdout).stopped, false)

  const autoEvents = await runCli(['--events', '--limit', '1', ...baseArgs], env)
  assert.equal(autoEvents.code, 0, autoEvents.stderr)
  const eventsJson = JSON.parse(autoEvents.stdout)
  assert.equal(eventsJson.ok, true)
  assert.ok(Array.isArray(eventsJson.events))

  const finalStop = await runCli(['stop', ...baseArgs], env)
  assert.equal(finalStop.code, 0, finalStop.stderr)
  assert.equal(JSON.parse(finalStop.stdout).stopped, true)
})

test('CLI 可选扩展闭环：instances / workflow list / workflow search（复用示例目录）', { timeout: 20_000 }, async (t) => {
  const requests = []
  const server = createHttpServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null })
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true, extensionConnected: true, timestamp: Date.now() }))
      return
    }
    if (req.url === '/instances') {
      res.end(JSON.stringify({ ok: true, multiInstance: false, screencastEnabled: false, instances: [{ instanceId: 'mock-1' }] }))
      return
    }
    res.end(JSON.stringify({ ok: true, result: { success: true, steps: 4 } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })

  const baseArgs = ['--host', '127.0.0.1', '--port', String(server.address().port), '--no-auto-start']
  const env = { PILOT_WORKFLOW_DIR: exampleWorkflowDir }

  const instRes = await runCli(['instances', ...baseArgs], env)
  assert.equal(instRes.code, 0, instRes.stderr)
  assert.equal(JSON.parse(instRes.stdout).instances[0].instanceId, 'mock-1')

  const wfList = await runCli(['workflow', 'list', ...baseArgs], env)
  assert.equal(wfList.code, 0, wfList.stderr)
  assert.ok(JSON.parse(wfList.stdout).workflows.includes('search'))

  const wfRun = await runCli([
    'workflow', 'search',
    '--input', 'keyword=demo',
    '--taskId', 't-wf',
    '--targetId', 'vtab-9',
    '--epoch', '2',
    ...baseArgs,
  ], env)
  assert.equal(wfRun.code, 0, wfRun.stderr)
  const cdpReq = requests.find(r => r.url === '/cdp')
  assert.equal(cdpReq.body.method, 'Extension.batch')
  assert.equal(cdpReq.body.taskId, 't-wf')
  assert.equal(cdpReq.body.params.targetId, 'vtab-9')
  assert.equal(cdpReq.body.params.epoch, 2)
  assert.equal(cdpReq.body.params.actions[0].params.text, 'demo')
})

test('CLI 可选扩展闭环：wait-event / subscribe-events / screencast start-stream-stop', { timeout: 30_000 }, async (t) => {
  const token = 'cli-addons-token'
  const child = spawn(process.execPath, [cliPath, 'serve', '--host', '127.0.0.1', '--port', '0', '--token', token, '--screencast'], {
    env: { ...process.env, PILOT_MULTI_INSTANCE: '0' },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let ws
  t.after(async () => {
    ws?.terminate()
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
  })

  let port
  for await (const line of createInterface({ input: child.stderr })) {
    const m = /relay listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(line)
    if (m) {
      port = Number(m[1])
      break
    }
  }
  child.stderr.resume()
  assert.ok(port)

  ws = new WebSocket(`ws://127.0.0.1:${port}/extension`, { origin: `chrome-extension://${'a'.repeat(32)}` })
  ws.on('message', (data) => {
    const msg = JSON.parse(data)
    if (msg.method === 'forwardCDPCommand') {
      if (msg.params.method === 'Extension.startScreencast') {
        ws.send(JSON.stringify({ id: msg.id, result: { previewId: msg.params.params.previewId } }))
      } else {
        ws.send(JSON.stringify({ id: msg.id, result: { stopped: true } }))
      }
    }
  })
  await once(ws, 'open')
  ws.send(JSON.stringify({ method: 'extensionHello', params: { instanceId: 'browser-cli', capabilities: ['screencast'] } }))

  const baseArgs = ['--host', '127.0.0.1', '--port', String(port), '--no-auto-start']
  const env = { PILOT_TOKEN: token }
  const sessionId = 'pilot-tab-1-7'
  const url = 'https://example.test/'

  // 等待实例上线
  const inst = await runCli(['instances', ...baseArgs], env)
  assert.equal(inst.code, 0, inst.stderr)
  const instData = JSON.parse(inst.stdout)
  assert.equal(instData.screencastEnabled, true)
  assert.equal(instData.instances[0].instanceId, 'browser-cli')

  // 1. wait-event
  const waitPromise = runCli(['wait-event', '--taskId', 't1', '--methods', 'Relay.taskResumed', '--timeout', '5000', ...baseArgs], env)
  setTimeout(() => {
    ws.send(JSON.stringify({ method: 'forwardCDPEvent', params: { method: 'Relay.taskResumed', taskId: 't1', tabId: 7, sessionId, url, params: { ok: 1 } } }))
  }, 250)
  const waited = await waitPromise
  assert.equal(waited.code, 0, waited.stderr)
  assert.equal(JSON.parse(waited.stdout).event.method, 'Relay.taskResumed')

  // 2. subscribe-events --limit 1
  const subPromise = runCli(['subscribe-events', '--taskId', 't1', '--methods', 'Relay.taskResumed', '--limit', '1', '--timeout', '5000', ...baseArgs], env)
  setTimeout(() => {
    ws.send(JSON.stringify({ method: 'forwardCDPEvent', params: { method: 'Relay.taskResumed', taskId: 't1', tabId: 7, sessionId, url, params: { ok: 2 } } }))
  }, 250)
  const sub = await subPromise
  assert.equal(sub.code, 0, sub.stderr)
  const subLines = sub.stdout.trim().split('\n').map(l => JSON.parse(l))
  assert.equal(subLines[0].type, 'ready')
  assert.equal(subLines[1].params.ok, 2)

  // 3a. screencast start -> stop（显式释放未拉流的租约）
  const scA = await runCli(['screencast', 'start', '--taskId', 't1', '--sessionId', sessionId, '--epoch', '3', '--maxFps', '2', ...baseArgs], env)
  assert.equal(scA.code, 0, scA.stderr)
  const { previewId: previewIdA } = JSON.parse(scA.stdout)
  assert.ok(previewIdA)
  const stopped = await runCli(['screencast', 'stop', '--taskId', 't1', '--previewId', previewIdA, ...baseArgs], env)
  assert.equal(stopped.code, 0, stopped.stderr)
  assert.equal(JSON.parse(stopped.stdout).ok, true)

  // 3b. screencast start -> stream --limit 1（流结束断开自动释放租约）
  const started = await runCli(['screencast', 'start', '--taskId', 't1', '--sessionId', sessionId, '--epoch', '3', '--maxFps', '2', ...baseArgs], env)
  assert.equal(started.code, 0, started.stderr)
  const { previewId } = JSON.parse(started.stdout)
  assert.ok(previewId)

  const streamPromise = runCli(['screencast', 'stream', '--taskId', 't1', '--previewId', previewId, '--limit', '1', '--timeout', '5000', ...baseArgs], env)
  setTimeout(() => {
    ws.send(JSON.stringify({
      method: 'forwardCDPEvent',
      params: { method: 'Page.screencastFrame', taskId: 't1', sessionId, url, previewId, epoch: 3, params: { data: 'YQ==', sessionId: 1 } },
    }))
  }, 250)
  const streamed = await streamPromise
  assert.equal(streamed.code, 0, streamed.stderr)
  const frameLines = streamed.stdout.trim().split('\n').map(l => JSON.parse(l))
  assert.equal(frameLines[0].type, 'ready')
  assert.equal(frameLines[1].data, 'YQ==')
})

test('Screencast 默认关闭时 CLI 返回 screencast_disabled 明确提示', { timeout: 20_000 }, async (t) => {
  const port = await findFreePort()
  const baseArgs = ['--host', '127.0.0.1', '--port', String(port)]
  const env = { PILOT_TOKEN: 'cli-disabled-sc-token', PILOT_SCREENCAST: '0' }
  t.after(async () => { await runCli(['stop', ...baseArgs], env) })

  const startRes = await runCli(['start', ...baseArgs], env)
  assert.equal(startRes.code, 0, startRes.stderr)

  const sc = await runCli(['screencast', 'start', '--taskId', 't1', '--sessionId', 'pilot-tab-1-7', '--epoch', '1', ...baseArgs], env)
  assert.notEqual(sc.code, 0)
  assert.match(sc.stdout + sc.stderr, /screencast_disabled/)
})
