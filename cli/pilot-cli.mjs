#!/usr/bin/env node
/**
 * Agent Browser Pilot CLI — 统一入口（内置本机连接服务自动托管）。
 *
 * 业务层无需感知或手工启动任何独立服务：执行健康检查、列表或交互命令时，
 * 若目标为本机回环地址且服务未运行，CLI 将自动在后台按需拉起。
 *
 * 常用命令：
 *   node cli/pilot-cli.mjs start                              # 幂等启动后台服务
 *   node cli/pilot-cli.mjs stop                               # 优雅停止后台服务
 *   node cli/pilot-cli.mjs status                             # 查看连接状态（等价 --health）
 *   node cli/pilot-cli.mjs instances                          # 列出已连接浏览器实例
 *   node cli/pilot-cli.mjs wait-event [filters]               # 阻塞等待单个匹配事件
 *   node cli/pilot-cli.mjs subscribe-events [filters]         # 有界订阅 NDJSON 事件流
 *   node cli/pilot-cli.mjs screencast <start|stream|stop>     # 管理实时画面流租约
 *   node cli/pilot-cli.mjs mcp                                # 启动可选 MCP Stdio 扩展
 *   node cli/pilot-cli.mjs workflow <list|name> [--input k=v] # 查看或执行本地工作流模板
 *   node cli/pilot-cli.mjs --health                           # 健康检查（自动拉起）
 *   node cli/pilot-cli.mjs --verify                           # 冒烟测试
 *   node cli/pilot-cli.mjs --list-tabs                        # 列出已授权/可操作标签
 *   node cli/pilot-cli.mjs --method <method> [options]        # 执行浏览器指令
 */

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { parseArgs } from 'node:util'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { loadEnvFiles, createEnvGetter } from './internal/env.mjs'
import { startLocalService } from './internal/server.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const DEFAULT_WORKFLOW_DIR = join(__dirname, '..', 'workflows')
const dotEnv = loadEnvFiles([join(__dirname, '..', '.env'), join(process.cwd(), '.env')])
const getEnv = createEnvGetter(dotEnv)

const AUTO_START_MAX_POLLS = 15
const AUTO_START_INTERVAL_MS = 200
const DEFAULT_STREAM_TIMEOUT_MS = 60_000

// ── 安全退出（绕过 Windows Node.js 在 fetch 后立即 process.exit 的 libuv assertion） ──

function safeExit(code) {
  return new Promise(() => {
    setTimeout(() => process.exit(code), 100)
  })
}

// ── 参数解析 ──

const { values, positionals } = parseArgs({
  options: {
    host: { type: 'string' },
    ip: { type: 'string' },
    port: { type: 'string' },
    base: { type: 'string' },
    method: { type: 'string' },
    methods: { type: 'string' },
    params: { type: 'string', default: '{}' },
    paramsFile: { type: 'string' },
    sessionId: { type: 'string' },
    targetId: { type: 'string' },
    tabId: { type: 'string' },
    taskId: { type: 'string' },
    instanceId: { type: 'string' },
    previewId: { type: 'string' },
    format: { type: 'string' },
    quality: { type: 'string' },
    maxWidth: { type: 'string' },
    maxHeight: { type: 'string' },
    maxFps: { type: 'string' },
    ttlMs: { type: 'string' },
    epoch: { type: 'string' },
    token: { type: 'string' },
    timeout: { type: 'string' },
    batchFile: { type: 'string' },
    since: { type: 'string' },
    limit: { type: 'string' },
    input: { type: 'string', multiple: true },
    events: { type: 'boolean', default: false },
    'clear-events': { type: 'boolean', default: false },
    instances: { type: 'boolean', default: false },
    health: { type: 'boolean', default: false },
    verify: { type: 'boolean', default: false },
    confirm: { type: 'boolean', default: false },
    'list-tabs': { type: 'boolean', default: false },
    'reuse-tab': { type: 'boolean', default: false },
    'no-auto-start': { type: 'boolean', default: false },
    'multi-instance': { type: 'boolean', default: false },
    screencast: { type: 'boolean', default: false },
  },
  allowPositionals: true,
})

const subcommand = positionals[0] || ''

// ── 连接参数解析 ──

function resolveBase() {
  if (values.base) return values.base.replace(/\/$/, '')

  const envBase = getEnv('PILOT_BASE') || getEnv('BROWSER_BRIDGE_BASE')
  if (envBase) return envBase.replace(/\/$/, '')

  const host = values.host || values.ip || getEnv('PILOT_HOST', getEnv('BROWSER_BRIDGE_HOST', getEnv('BRIDGE_HOST', '127.0.0.1')))
  const port = values.port || getEnv('PILOT_PORT', getEnv('BROWSER_BRIDGE_PORT', getEnv('BRIDGE_PORT', '9236')))
  return `http://${host}:${port}`
}

function resolveToken() {
  return values.token || getEnv('PILOT_TOKEN', getEnv('BROWSER_BRIDGE_TOKEN', getEnv('BRIDGE_TOKEN', '')))
}

function isLoopbackHost(hostname) {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return clean === 'localhost' || clean === '::1' || (isIP(clean) === 4 && clean.startsWith('127.'))
}

function parseLoopbackTarget(base) {
  try {
    const url = new URL(base)
    if (url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) return null
    const host = url.hostname.toLowerCase() === 'localhost' ? '127.0.0.1' : url.hostname.replace(/^\[|\]$/g, '')
    const port = url.port ? Number(url.port) : 80
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
    return { host, port }
  } catch {
    return null
  }
}

function isConnectionRefused(err) {
  if (!err) return false
  if (err.code === 'ECONNREFUSED') return true
  if (err.cause?.code === 'ECONNREFUSED') return true
  if (Array.isArray(err.cause?.errors)) {
    return err.cause.errors.some(item => item?.code === 'ECONNREFUSED')
  }
  return false
}

function parseNonNegInt(raw, flagName) {
  if (raw === undefined || raw === null || raw === '') return undefined
  const text = String(raw).trim()
  const num = Number(text)
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(num)) {
    throw new Error(`${flagName} 须为非负安全整数`)
  }
  return num
}

function parsePositiveInt(raw, flagName) {
  const num = parseNonNegInt(raw, flagName)
  if (num !== undefined && num <= 0) {
    throw new Error(`${flagName} 须为正整数`)
  }
  return num
}

function parseMethodsList(raw) {
  if (!raw) return undefined
  const list = String(raw).split(',').map(item => item.trim()).filter(Boolean)
  return list.length ? list : undefined
}

function buildScopePayload() {
  const payload = {}
  if (values.instanceId) payload.instanceId = values.instanceId
  if (values.taskId) payload.taskId = values.taskId
  if (values.sessionId) payload.sessionId = values.sessionId
  if (values.targetId) payload.targetId = values.targetId
  const tabId = parseNonNegInt(values.tabId, '--tabId')
  if (tabId !== undefined) payload.tabId = tabId
  return payload
}

// ── 用户确认 ──

async function confirmWithUser(message) {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  return new Promise((resolve) => {
    rl.question(`${message} (y/N): `, (answer) => {
      rl.close()
      resolve(answer.trim().toLowerCase() === 'y')
    })
  })
}

// ── HTTP 与后台服务托管 ──

function parseTimeoutMs() {
  if (!values.timeout) return undefined
  const n = Number(values.timeout)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return Math.round(n)
}

function authHeaders(token, json = false) {
  const headers = {}
  if (json) headers['Content-Type'] = 'application/json'
  if (token) headers['X-Bridge-Token'] = token
  return headers
}

async function getHealth(base, token, timeoutMs = 5_000) {
  const r = await fetch(`${base}/health`, {
    headers: authHeaders(token),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  })
  const text = await r.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error(`健康检查响应非 JSON: ${text.slice(0, 200)}`)
  }
  return { ok: r.ok, status: r.status, data }
}

async function probeHealth(base, token, timeoutMs = 1_500) {
  try {
    return { reachable: true, ...(await getHealth(base, token, timeoutMs)) }
  } catch (error) {
    return { reachable: false, error }
  }
}

async function ensureLocalService(base, token, { force = false } = {}) {
  const probe = await probeHealth(base, token)
  if (probe.reachable) {
    return { started: false, alreadyRunning: true, ok: probe.ok, status: probe.status, data: probe.data }
  }
  if (!force && values['no-auto-start']) {
    throw probe.error
  }
  const target = parseLoopbackTarget(base)
  if (!target || !isConnectionRefused(probe.error)) {
    throw probe.error
  }

  // 安全：Token 经由环境变量传递，避免暴露在子进程命令行参数中
  const child = spawn(process.execPath, [__filename, 'serve', '--host', target.host, '--port', String(target.port)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      ...(token ? { PILOT_TOKEN: token } : {}),
      ...(values['multi-instance'] ? { PILOT_MULTI_INSTANCE: '1' } : {}),
      ...(values.screencast ? { PILOT_SCREENCAST: '1' } : {}),
    },
  })
  child.unref()

  let lastError = probe.error
  for (let i = 0; i < AUTO_START_MAX_POLLS; i++) {
    await sleep(AUTO_START_INTERVAL_MS)
    const next = await probeHealth(base, token, 1_500)
    if (next.reachable) {
      return { started: true, alreadyRunning: false, ok: next.ok, status: next.status, data: next.data }
    }
    lastError = next.error
  }
  throw new Error(`本机服务自动启动超时（${base}）: ${lastError instanceof Error ? lastError.message : lastError}`)
}

async function postCdp(base, token, body, timeoutMs) {
  const payload = { instanceId: values.instanceId, ...body, ...(timeoutMs ? { timeoutMs } : {}) }
  const r = await fetch(`${base}/cdp`, {
    method: 'POST',
    headers: authHeaders(token, true),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(Math.max(35_000, (timeoutMs || 0) + 5_000)),
    redirect: 'error',
  })
  const text = await r.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error(`响应非 JSON: ${text.slice(0, 200)}`)
  }
  if (!r.ok || !data.ok) {
    throw new Error(data.error || `HTTP ${r.status}`)
  }
  return data.result
}

async function postJsonEndpoint(base, path, token, body, timeoutMs = 35_000) {
  const r = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: authHeaders(token, true),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  })
  const text = await r.text()
  console.log(text)
  return r.ok
}

async function streamNdjson(base, path, token, body, { limit, timeoutMs = DEFAULT_STREAM_TIMEOUT_MS } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('stream timeout')), timeoutMs)
  let reader
  let delivered = 0
  try {
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: authHeaders(token, true),
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: 'error',
    })
    if (!r.ok || !r.body) {
      const text = await r.text().catch(() => '')
      console.error(text || `HTTP ${r.status}`)
      return false
    }
    reader = r.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        console.log(line)
        let parsed = null
        try { parsed = JSON.parse(line) } catch { /* raw output already printed */ }
        if (parsed?.type === 'closed' || parsed?.type === 'end') return true
        if (parsed?.type !== 'ready') {
          delivered++
          if (limit !== undefined && delivered >= limit) return true
        }
      }
    }
    const tail = buffer.trim()
    if (tail) console.log(tail)
    return true
  } catch (err) {
    if (controller.signal.aborted && delivered > 0) return true
    if (controller.signal.aborted && limit === undefined) return true
    console.error('订阅流中断:', err instanceof Error ? err.message : err)
    return false
  } finally {
    clearTimeout(timer)
    if (reader) await reader.cancel().catch(() => {})
  }
}

async function listTabs(base, token, timeoutMs) {
  try {
    return await postCdp(base, token, {
      method: 'Extension.listTabs',
      taskId: values.taskId,
      params: {},
    }, timeoutMs)
  } catch {
    const { data } = await getHealth(base, token)
    return { tabs: [], health: data }
  }
}

function parseWorkflowInputs() {
  const inputs = {}
  if (values.paramsFile) {
    const raw = readFileSync(String(values.paramsFile), 'utf8').trim()
    const parsed = JSON.parse(raw || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('paramsFile 须为 JSON 对象')
    }
    Object.assign(inputs, parsed)
  } else if (values.params && values.params !== '{}') {
    const parsed = JSON.parse(values.params.trim() || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('params 须为 JSON 对象')
    }
    Object.assign(inputs, parsed)
  }
  for (const pair of values.input || []) {
    const eq = pair.indexOf('=')
    if (eq <= 0) throw new Error(`无效的 --input 参数（应为 key=value）: ${pair}`)
    inputs[pair.slice(0, eq)] = pair.slice(eq + 1)
  }
  return inputs
}

function printUsage() {
  console.error('核心命令:')
  console.error('  node cli/pilot-cli.mjs start                              # 幂等启动本机后台服务')
  console.error('  node cli/pilot-cli.mjs stop                               # 优雅停止本机后台服务')
  console.error('  node cli/pilot-cli.mjs status                             # 查看连接状态')
  console.error('  node cli/pilot-cli.mjs --health                           # 健康检查（按需自动启动）')
  console.error('  node cli/pilot-cli.mjs --verify                           # 冒烟测试')
  console.error('  node cli/pilot-cli.mjs --list-tabs                        # 列出已授权/可操作标签')
  console.error('  node cli/pilot-cli.mjs --method <method> [options]        # 执行浏览器指令')
  console.error('')
  console.error('可选扩展命令:')
  console.error('  node cli/pilot-cli.mjs instances                          # 列出已连接浏览器实例')
  console.error('  node cli/pilot-cli.mjs wait-event [scope] [--methods a,b] # 阻塞等待单个事件')
  console.error('  node cli/pilot-cli.mjs subscribe-events [scope] [--limit] # 有界订阅 NDJSON 事件流')
  console.error('  node cli/pilot-cli.mjs screencast start [scope]           # 开启实时画面流租约')
  console.error('  node cli/pilot-cli.mjs screencast stream --previewId <id> # 有界读取画面帧流')
  console.error('  node cli/pilot-cli.mjs screencast stop --previewId <id>   # 停止并释放画面流租约')
  console.error('  node cli/pilot-cli.mjs mcp                                # 启动可选 MCP Stdio 扩展')
  console.error('  node cli/pilot-cli.mjs workflow list                      # 列出可用本地工作流')
  console.error('  node cli/pilot-cli.mjs workflow <name> [--input k=v]      # 执行本地工作流模板')
  console.error('')
  console.error('常用选项:')
  console.error('  --host / --ip <host> 服务地址（默认 127.0.0.1，仅限本机回环自动启动）')
  console.error('  --port <port>        服务端口（默认 9236）')
  console.error('  --base <url>         完整服务地址（覆盖 host+port）')
  console.error('  --token <token>      认证令牌')
  console.error('  --params <json>      参数 JSON 字符串')
  console.error('  --paramsFile <path>  参数 JSON 文件')
  console.error('  --input <k=v>        工作流输入参数（可多次指定）')
  console.error('  --sessionId <id>     目标标签会话 ID')
  console.error('  --targetId <id>      目标标签 ID')
  console.error('  --tabId <n>          Chrome 标签数字 ID')
  console.error('  --taskId <id>        任务 ID')
  console.error('  --instanceId <id>    浏览器实例 ID')
  console.error('  --epoch <n>          当前标签控制版本')
  console.error('  --multi-instance     启动服务时启用多浏览器实例模式')
  console.error('  --screencast         启动服务时启用实时画面流')
  console.error('  --reuse-tab          复用已打开的相同 URL 标签')
  console.error('  --no-auto-start      禁止在服务未运行时自动拉起')
  console.error('  --confirm            执行前确认连接信息')
}

// ── 主流程 ──

async function main() {
  const base = resolveBase()
  const token = resolveToken()
  const timeoutMs = parseTimeoutMs()

  // 前台托管模式（供内部自动拉起及测试使用，不触发 safeExit）
  if (subcommand === 'serve') {
    const host = values.host || values.ip
    const port = values.port
    startLocalService({
      ...(host ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(values.token !== undefined ? { token: values.token } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(values['multi-instance'] ? { multiInstance: true } : {}),
      ...(values.screencast ? { screencast: true } : {}),
    })
    return
  }

  // 可选 MCP Stdio 扩展入口（静默确保后台服务就绪，绝不污染 stdout）
  if (subcommand === 'mcp') {
    if (!values['no-auto-start']) {
      try {
        await ensureLocalService(base, token)
      } catch (e) {
        console.error('[agent-browser-pilot] auto-start skipped:', e instanceof Error ? e.message : e)
      }
    }
    const { runMcpServer } = await import('../addons/mcp/pilot-mcp.mjs')
    await runMcpServer({ base, token })
    return
  }

  // ── 生命周期：start ──

  if (subcommand === 'start') {
    try {
      const target = parseLoopbackTarget(base)
      if (!target) {
        console.error(`仅支持对本机回环地址执行 start: ${base}`)
        await safeExit(1)
        return
      }
      const res = await ensureLocalService(base, token, { force: true })
      console.log(JSON.stringify({
        ok: Boolean(res.ok),
        started: res.started,
        alreadyRunning: res.alreadyRunning,
        extensionConnected: Boolean(res.data?.extensionConnected),
        timestamp: res.data?.timestamp ?? Date.now(),
      }, null, 2))
      await safeExit(res.ok ? 0 : 1)
    } catch (e) {
      console.error('启动本机服务失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
    }
    return
  }

  // ── 生命周期：stop ──

  if (subcommand === 'stop') {
    const target = parseLoopbackTarget(base)
    if (!target) {
      console.error(`仅支持对本机回环地址执行 stop: ${base}`)
      await safeExit(1)
      return
    }
    try {
      const r = await fetch(`${base}/shutdown`, {
        method: 'POST',
        headers: authHeaders(token),
        signal: AbortSignal.timeout(5_000),
        redirect: 'error',
      })
      const text = await r.text()
      if (!r.ok) {
        console.error(text || `HTTP ${r.status}`)
        await safeExit(1)
        return
      }
      for (let i = 0; i < 10; i++) {
        await sleep(200)
        const probe = await probeHealth(base, token, 500)
        if (!probe.reachable) break
      }
      console.log(JSON.stringify({ ok: true, stopped: true }))
      await safeExit(0)
    } catch (e) {
      if (isConnectionRefused(e)) {
        console.log(JSON.stringify({ ok: true, stopped: false, reason: 'not_running' }))
        await safeExit(0)
        return
      }
      console.error('停止本机服务失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
    }
    return
  }

  // 用户确认模式
  if (values.confirm) {
    console.error(`目标服务地址: ${base}`)
    if (token) console.error(`使用令牌: ${token.slice(0, 4)}****`)
    const ok = await confirmWithUser('确认连接此地址？')
    if (!ok) {
      console.error('已取消。')
      await safeExit(0)
      return
    }
  }

  // ── 可选扩展：instances ──

  if (subcommand === 'instances' || values.instances) {
    try {
      await ensureLocalService(base, token)
      const r = await fetch(`${base}/instances`, {
        headers: authHeaders(token),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      })
      console.log(await r.text())
      await safeExit(r.ok ? 0 : 1)
    } catch (e) {
      console.error('查询浏览器实例失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
    }
    return
  }

  // ── 可选扩展：wait-event / subscribe-events ──

  if (subcommand === 'wait-event' || subcommand === 'subscribe-events') {
    try {
      const payload = buildScopePayload()
      const methods = parseMethodsList(values.methods)
      if (methods) payload.methods = methods
      if (values.since) payload.since = values.since
      if (subcommand === 'wait-event') {
        if (timeoutMs) payload.timeoutMs = timeoutMs
        await ensureLocalService(base, token)
        const ok = await postJsonEndpoint(base, '/events/wait', token, payload, Math.max(35_000, (timeoutMs || 0) + 5_000))
        await safeExit(ok ? 0 : 1)
      } else {
        const limit = parsePositiveInt(values.limit, '--limit')
        await ensureLocalService(base, token)
        const ok = await streamNdjson(base, '/events/subscribe', token, payload, {
          limit,
          timeoutMs: timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS,
        })
        await safeExit(ok ? 0 : 1)
      }
    } catch (e) {
      console.error('事件订阅失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
    }
    return
  }

  // ── 可选扩展：screencast <start|stream|stop> ──

  if (subcommand === 'screencast') {
    const action = positionals[1] || ''
    if (!['start', 'stream', 'stop'].includes(action)) {
      console.error('用法: node cli/pilot-cli.mjs screencast <start|stream|stop> [options]')
      await safeExit(1)
      return
    }
    try {
      if (action === 'start') {
        const payload = buildScopePayload()
        const epoch = parseNonNegInt(values.epoch, '--epoch')
        if (epoch !== undefined) payload.epoch = epoch
        if (values.format) payload.format = values.format
        const quality = parsePositiveInt(values.quality, '--quality')
        if (quality !== undefined) payload.quality = quality
        const maxWidth = parsePositiveInt(values.maxWidth, '--maxWidth')
        if (maxWidth !== undefined) payload.maxWidth = maxWidth
        const maxHeight = parsePositiveInt(values.maxHeight, '--maxHeight')
        if (maxHeight !== undefined) payload.maxHeight = maxHeight
        const maxFps = parsePositiveInt(values.maxFps, '--maxFps')
        if (maxFps !== undefined) payload.maxFps = maxFps
        const ttlMs = parsePositiveInt(values.ttlMs, '--ttlMs')
        if (ttlMs !== undefined) payload.ttlMs = ttlMs
        await ensureLocalService(base, token)
        const ok = await postJsonEndpoint(base, '/screencast/start', token, payload, Math.max(35_000, (timeoutMs || 0) + 5_000))
        await safeExit(ok ? 0 : 1)
      } else if (action === 'stream') {
        if (!values.previewId) throw new Error('screencast stream 必须提供 --previewId')
        const payload = { previewId: values.previewId }
        if (values.instanceId) payload.instanceId = values.instanceId
        if (values.taskId) payload.taskId = values.taskId
        const limit = parsePositiveInt(values.limit, '--limit')
        await ensureLocalService(base, token)
        const ok = await streamNdjson(base, '/screencast/stream', token, payload, {
          limit,
          timeoutMs: timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS,
        })
        await safeExit(ok ? 0 : 1)
      } else {
        if (!values.previewId) throw new Error('screencast stop 必须提供 --previewId')
        const payload = { previewId: values.previewId }
        if (values.instanceId) payload.instanceId = values.instanceId
        if (values.taskId) payload.taskId = values.taskId
        await ensureLocalService(base, token)
        const ok = await postJsonEndpoint(base, '/screencast/stop', token, payload, 15_000)
        await safeExit(ok ? 0 : 1)
      }
    } catch (e) {
      console.error('画面流操作失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
    }
    return
  }

  // ── 可选扩展：workflow <list|name> ──

  if (subcommand === 'workflow') {
    const name = positionals[1]
    if (!name) {
      console.error('请指定工作流名称或 list: node cli/pilot-cli.mjs workflow <list|name> [--input key=value]')
      await safeExit(1)
      return
    }
    try {
      const { listWorkflows, loadWorkflow, interpolateWorkflow } = await import('../addons/workflow/pilot-workflow.mjs')
      const dir = getEnv('PILOT_WORKFLOW_DIR', getEnv('BROWSER_RELAY_WORKFLOW_DIR', DEFAULT_WORKFLOW_DIR))
      if (name === 'list') {
        const workflows = await listWorkflows(dir)
        console.log(JSON.stringify({ ok: true, dir, workflows }, null, 2))
        await safeExit(0)
        return
      }
      const inputs = parseWorkflowInputs()
      const flow = await loadWorkflow(dir, name)
      const batch = interpolateWorkflow(flow, inputs)
      const epoch = parseNonNegInt(values.epoch, '--epoch')
      const tabId = parseNonNegInt(values.tabId, '--tabId')
      await ensureLocalService(base, token)
      const result = await postCdp(base, token, {
        method: 'Extension.batch',
        params: {
          ...batch,
          ...(values.targetId ? { targetId: values.targetId } : {}),
          ...(tabId !== undefined ? { tabId } : {}),
          ...(epoch !== undefined ? { epoch } : {}),
        },
        sessionId: values.sessionId,
        taskId: values.taskId,
        instanceId: values.instanceId,
      }, timeoutMs)
      console.log(JSON.stringify(result, null, 2))
      await safeExit(result?.success === false ? 1 : 0)
    } catch (e) {
      console.error('执行工作流失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
    }
    return
  }

  if (subcommand && subcommand !== 'status') {
    console.error(`未知子命令: ${subcommand}`)
    printUsage()
    await safeExit(1)
    return
  }

  // ── 事件缓冲查询 / 清理 ──

  if (values.events || values['clear-events']) {
    try {
      await ensureLocalService(base, token)
      if (values['clear-events'] && !values.events) {
        const r = await fetch(`${base}/events`, {
          method: 'DELETE',
          headers: authHeaders(token),
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
        })
        console.log(await r.text())
        await safeExit(r.ok ? 0 : 1)
        return
      }
      const qs = new URLSearchParams()
      if (values.since) qs.set('since', values.since)
      if (values.sessionId) qs.set('sessionId', values.sessionId)
      if (values.method) qs.set('method', values.method)
      if (values.limit) qs.set('limit', values.limit)
      if (values['clear-events']) qs.set('clear', '1')
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      const r = await fetch(`${base}/events${suffix}`, {
        headers: authHeaders(token),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      })
      console.log(await r.text())
      await safeExit(r.ok ? 0 : 1)
    } catch (e) {
      console.error('查询事件失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
    }
    return
  }

  // ── 批量执行 /cdp/batch ──

  if (values.batchFile) {
    let raw
    try {
      raw = readFileSync(String(values.batchFile), 'utf8')
    } catch (e) {
      console.error('读取 batchFile 失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
      return
    }
    let parsed
    try {
      parsed = JSON.parse(raw.trim() || '{}')
    } catch (e) {
      console.error('batchFile 须为合法 JSON:', e.message)
      await safeExit(1)
      return
    }
    const batchBody = Array.isArray(parsed) ? { commands: parsed } : { ...parsed }
    if (timeoutMs && !batchBody.timeoutMs) batchBody.timeoutMs = timeoutMs
    if (values.instanceId && !batchBody.instanceId) batchBody.instanceId = values.instanceId
    if (values.taskId && !batchBody.taskId) batchBody.taskId = values.taskId
    try {
      await ensureLocalService(base, token)
      const r = await fetch(`${base}/cdp/batch`, {
        method: 'POST',
        headers: authHeaders(token, true),
        body: JSON.stringify(batchBody),
        signal: AbortSignal.timeout(125_000),
        redirect: 'error',
      })
      console.log(await r.text())
      await safeExit(r.ok ? 0 : 1)
    } catch (e) {
      console.error('批量请求失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
    }
    return
  }

  // ── 标签列表 ──

  if (values['list-tabs']) {
    try {
      const ensured = await ensureLocalService(base, token)
      if (!ensured.ok || !ensured.data?.extensionConnected) {
        console.error('浏览器扩展尚未连接。请确认 Chrome 中已启用 Agent Browser Pilot 开关。')
        await safeExit(1)
        return
      }
      const result = await listTabs(base, token, timeoutMs)
      console.log(JSON.stringify(result, null, 2))
      await safeExit(0)
    } catch (e) {
      console.error('获取标签列表失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
    }
    return
  }

  // ── 健康检查 / 冒烟测试 ──

  if (subcommand === 'status' || values.health || values.verify) {
    let healthResult
    try {
      healthResult = await ensureLocalService(base, token)
    } catch (e) {
      console.error('无法连接本机浏览器服务:', e instanceof Error ? e.message : e)
      await safeExit(1)
      return
    }
    console.log(JSON.stringify(healthResult.data, null, 2))
    if (!healthResult.data?.extensionConnected) {
      console.error('extensionConnected=false：请在 Chrome 工具栏打开 Agent Browser Pilot 并开启连接开关。')
      await safeExit(1)
      return
    }
    if (!values.verify) {
      await safeExit(healthResult.ok ? 0 : 1)
      return
    }

    try {
      if (!healthResult.ok || healthResult.data.extensionConnected !== true) {
        throw new Error('健康检查未确认扩展已连接')
      }
      const html = `<!doctype html><title>Agent Browser Pilot Verify</title><!-- ${randomUUID()} -->`
      const url = `data:text/html,${encodeURIComponent(html)}`
      const created = await postCdp(base, token, {
        method: 'Target.createTarget',
        params: { url, createInWindow: true },
      })
      if (created?.reused) throw new Error('createTarget 返回 reused，已跳过关闭')
      if (created?.requiresAuth || created?.success === false) {
        throw new Error(created.error || 'createTarget 未确认新建验证标签')
      }
      const targetId = created?.targetId
      if (typeof targetId !== 'string' || !targetId.trim()) {
        throw new Error('createTarget 未返回有效的 targetId')
      }
      const closed = await postCdp(base, token, { method: 'Target.closeTarget', params: { targetId } })
      if (closed?.success !== true || closed.skipped) {
        throw new Error(closed?.error || closed?.reason || 'closeTarget 未确认关闭验证标签')
      }
      console.log(JSON.stringify({ ok: true, smoke: 'createTarget+closeTarget 成功', targetId }))
      await safeExit(0)
    } catch (e) {
      console.error('冒烟测试失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
    }
    return
  }

  // ── 执行浏览器指令 ──

  const method = values.method
  if (!method || !String(method).trim()) {
    console.error('请指定 --method，或使用 start / stop / status / instances / wait-event / subscribe-events / screencast / mcp / workflow')
    console.error('')
    printUsage()
    await safeExit(1)
    return
  }

  let paramsRaw = values.params || '{}'
  if (values.paramsFile) {
    try {
      paramsRaw = readFileSync(String(values.paramsFile), 'utf8')
    } catch (e) {
      console.error('读取 paramsFile 失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
      return
    }
  }
  let params = {}
  try {
    params = JSON.parse(paramsRaw.trim() || '{}')
  } catch (e) {
    console.error('params 须为合法 JSON 对象字符串:', e.message)
    await safeExit(1)
    return
  }

  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    console.error('params 须为 JSON 对象')
    await safeExit(1)
    return
  }
  let epoch
  try {
    epoch = parseNonNegInt(values.epoch, '--epoch')
  } catch (e) {
    console.error(e.message)
    await safeExit(1)
    return
  }
  if (method.trim() === 'Target.createTarget' && values['reuse-tab']) params.reusePolicy ??= 'exact'
  const body = {
    method: String(method).trim(),
    params,
    sessionId: values.sessionId,
    taskId: values.taskId,
    instanceId: values.instanceId,
    epoch,
    ...(timeoutMs ? { timeoutMs } : {}),
  }

  try {
    await ensureLocalService(base, token)
    const r = await fetch(`${base}/cdp`, {
      method: 'POST',
      headers: authHeaders(token, true),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(35_000, (timeoutMs || 0) + 5_000)),
      redirect: 'error',
    })
    const text = await r.text()
    console.log(text)
    await safeExit(r.ok ? 0 : 1)
  } catch (e) {
    console.error('请求失败:', e instanceof Error ? e.message : e)
    await safeExit(1)
  }
}

main().catch(async (e) => {
  console.error(e)
  await safeExit(1)
})
