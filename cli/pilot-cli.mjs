#!/usr/bin/env node
/**
 * Agent Browser Pilot CLI — 通过 HTTP 调用 pilot-bridge 的 /cdp。
 *
 * 支持 .env 文件配置（无额外依赖），自动查找脚本目录和 CWD 下的 .env。
 *
 * 用法示例：
 *   node pilot-cli.mjs --health
 *   node pilot-cli.mjs --verify
 *   node pilot-cli.mjs --list-tabs
 *   node pilot-cli.mjs --method Target.createTarget --paramsFile ./params.json
 *   node pilot-cli.mjs --method Target.createTarget --paramsFile ./params.json --reuse-tab
 *   node pilot-cli.mjs --ip 192.168.1.20 --port 9236 --confirm --method Extension.extractContent --sessionId pilot-tab-1-123
 *
 * 环境变量（优先级：命令行 > .env > 系统环境变量）：
 *   BROWSER_BRIDGE_HOST   默认 127.0.0.1
 *   BROWSER_BRIDGE_PORT   默认 9236
 *   BROWSER_BRIDGE_BASE   完整地址（覆盖 HOST+PORT），如 http://192.168.1.20:9236
 *   BROWSER_BRIDGE_TOKEN  若桥接启用了 BRIDGE_TOKEN，在此设置
 */

import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { loadEnvFiles, createEnvGetter } from '../bridge/lib/env.mjs'

// ── .env 解析（复用共享模块；CWD .env 优先于脚本目录 .env） ──

const __dirname = dirname(fileURLToPath(import.meta.url))
const dotEnv = loadEnvFiles([join(__dirname, '..', '.env'), join(process.cwd(), '.env')])
const getEnv = createEnvGetter(dotEnv)

// ── 安全退出（绕过 Windows Node.js 在 fetch 后立即 process.exit 的 libuv assertion） ──

function safeExit(code) {
  return new Promise(() => {
    setTimeout(() => process.exit(code), 100)
  })
}

// ── 参数解析 ──

const { values } = parseArgs({
  options: {
    ip: { type: 'string' },
    port: { type: 'string' },
    base: { type: 'string' },
    method: { type: 'string' },
    params: { type: 'string', default: '{}' },
    paramsFile: { type: 'string' },
    sessionId: { type: 'string' },
    taskId: { type: 'string' },
    instanceId: { type: 'string' },
    epoch: { type: 'string' },
    token: { type: 'string' },
    timeout: { type: 'string' },
    batchFile: { type: 'string' },
    since: { type: 'string' },
    limit: { type: 'string' },
    events: { type: 'boolean', default: false },
    'clear-events': { type: 'boolean', default: false },
    health: { type: 'boolean', default: false },
    verify: { type: 'boolean', default: false },
    confirm: { type: 'boolean', default: false },
    'list-tabs': { type: 'boolean', default: false },
    'reuse-tab': { type: 'boolean', default: false },
  },
  allowPositionals: false,
})

// ── 连接参数解析 ──

function resolveBase() {
  // 命令行 --base 最高优先
  if (values.base) return values.base.replace(/\/$/, '')

  // 环境变量 BROWSER_BRIDGE_BASE
  const envBase = getEnv('PILOT_BASE') || getEnv('BROWSER_BRIDGE_BASE')
  if (envBase) return envBase.replace(/\/$/, '')

  // 命令行 --ip / --port 或环境变量
  const host = values.ip || getEnv('PILOT_HOST', getEnv('BROWSER_BRIDGE_HOST', '127.0.0.1'))
  const port = values.port || getEnv('PILOT_PORT', getEnv('BROWSER_BRIDGE_PORT', '9236'))
  return `http://${host}:${port}`
}

function resolveToken() {
  return values.token || getEnv('PILOT_TOKEN', getEnv('BROWSER_BRIDGE_TOKEN', ''))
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

// ── HTTP 请求 ──

function parseTimeoutMs() {
  if (!values.timeout) return undefined
  const n = Number(values.timeout)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return Math.round(n)
}

async function postCdp(base, token, body, timeoutMs) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers['X-Bridge-Token'] = token
  const payload = { instanceId: values.instanceId, ...body, ...(timeoutMs ? { timeoutMs } : {}) }
  const r = await fetch(`${base}/cdp`, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(Math.max(35_000, (timeoutMs || 0) + 5_000)), redirect: 'error' })
  const text = await r.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error(`CDP 响应非 JSON: ${text.slice(0, 200)}`)
  }
  if (!r.ok || !data.ok) {
    throw new Error(data.error || `HTTP ${r.status}`)
  }
  return data.result
}

async function getHealth(base, token) {
  const headers = {}
  if (token) headers['X-Bridge-Token'] = token
  const r = await fetch(`${base}/health`, { headers, signal: AbortSignal.timeout(5_000), redirect: 'error' })
  const text = await r.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error(`健康检查响应非 JSON: ${text.slice(0, 200)}`)
  }
  return { ok: r.ok, data }
}

// ── 标签列表查询 ──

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

// ── 主流程 ──

async function main() {
  const base = resolveBase()
  const token = resolveToken()

  // 用户确认模式
  if (values.confirm) {
    console.error(`目标桥接地址: ${base}`)
    if (token) console.error(`使用令牌: ${token.slice(0, 4)}****`)
    const ok = await confirmWithUser('确认连接此地址？')
    if (!ok) {
      console.error('已取消。')
      await safeExit(0)
      return
    }
  }

  const timeoutMs = parseTimeoutMs()

  // ── 事件缓冲查询 / 清理 ──

  if (values.events || values['clear-events']) {
    const headers = {}
    if (token) headers['X-Bridge-Token'] = token
    try {
      if (values['clear-events'] && !values.events) {
        const r = await fetch(`${base}/events`, { method: 'DELETE', headers, signal: AbortSignal.timeout(10_000), redirect: 'error' })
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
      const r = await fetch(`${base}/events${suffix}`, { headers, signal: AbortSignal.timeout(10_000), redirect: 'error' })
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
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers['X-Bridge-Token'] = token
    try {
      const r = await fetch(`${base}/cdp/batch`, {
        method: 'POST',
        headers,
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
      const { ok, data } = await getHealth(base, token)
      if (!ok || !data.extensionConnected) {
        console.error('中继未就绪，无法获取标签列表。')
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

  if (values.health || values.verify) {
    let healthResult
    try {
      healthResult = await getHealth(base, token)
    } catch (e) {
      console.error('无法连接中继:', e instanceof Error ? e.message : e)
      console.error(`请先启动 pilot-bridge，并确认地址正确: ${base}`)
      await safeExit(1)
      return
    }
    console.log(JSON.stringify(healthResult.data, null, 2))
    if (!healthResult.data.extensionConnected) {
      console.error(
        'extensionConnected=false：扩展未挂 WebSocket。请在本机 Chrome 打开 Agent Browser Pilot 并启用中继，且中继端口=控制端口+2。',
      )
      await safeExit(1)
      return
    }
    if (!values.verify) {
      await safeExit(healthResult.ok ? 0 : 1)
      return
    }

    // --verify：冒烟测试
    try {
      if (!healthResult.ok || healthResult.data.extensionConnected !== true) {
        throw new Error('健康检查未确认扩展已连接')
      }
      // data URL 跳过 hostname 复用，独立窗口避免触发受控标签淘汰。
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

  // ── 执行 CDP 命令 ──

  const method = values.method
  if (!method || !String(method).trim()) {
    console.error('请指定 --method，或使用 --health / --verify / --list-tabs')
    console.error('')
    console.error('用法:')
    console.error('  node pilot-cli.mjs --health                      # 健康检查')
    console.error('  node pilot-cli.mjs --verify                      # 冒烟测试')
    console.error('  node pilot-cli.mjs --list-tabs                   # 列出已打开标签')
    console.error('  node pilot-cli.mjs --method <method> [options]   # 执行 CDP 命令')
    console.error('')
    console.error('选项:')
    console.error('  --ip <host>         桥接 IP（默认 127.0.0.1）')
    console.error('  --port <port>       桥接端口（默认 9236）')
    console.error('  --base <url>        完整桥接地址（覆盖 ip+port）')
    console.error('  --token <token>     认证令牌')
    console.error('  --params <json>     CDP 参数 JSON 字符串')
    console.error('  --paramsFile <path> CDP 参数 JSON 文件')
    console.error('  --sessionId <id>    目标标签会话 ID')
    console.error('  --taskId <id>       任务 ID')
    console.error('  --instanceId <id>   浏览器实例 ID')
    console.error('  --epoch <n>         当前标签控制版本')
    console.error('  --reuse-tab         复用已打开的相同 URL 标签')
    console.error('  --confirm           执行前确认连接信息')
    await safeExit(1)
  }

  let paramsRaw = values.params || '{}'
  if (values.paramsFile) {
    try {
      paramsRaw = readFileSync(String(values.paramsFile), 'utf8')
    } catch (e) {
      console.error('读取 paramsFile 失败:', e instanceof Error ? e.message : e)
      await safeExit(1)
    }
  }
  let params = {}
  try {
    params = JSON.parse(paramsRaw.trim() || '{}')
  } catch (e) {
    console.error('params 须为合法 JSON 对象字符串:', e.message)
    await safeExit(1)
  }

  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    console.error('params 须为 JSON 对象')
    return safeExit(1)
  }
  const epoch = values.epoch == null ? undefined : Number(values.epoch)
  if (values.epoch != null && (!/^\d+$/.test(values.epoch) || !Number.isSafeInteger(epoch))) {
    console.error('--epoch 须为非负安全整数')
    return safeExit(1)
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

  const headers = { 'Content-Type': 'application/json' }
  if (token) headers['X-Bridge-Token'] = token

  try {
    const r = await fetch(`${base}/cdp`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(35_000, (timeoutMs || 0) + 5_000)),
      redirect: 'error',
    })
    const text = await r.text()
    console.log(text)
    await safeExit(r.ok ? 0 : 1)
  } catch (e) {
    console.error('请求失败:', e instanceof Error ? e.message : e)
    console.error(`请确认桥接服务已启动: ${base}`)
    await safeExit(1)
  }
}

main().catch(async (e) => {
  console.error(e)
  await safeExit(1)
})
