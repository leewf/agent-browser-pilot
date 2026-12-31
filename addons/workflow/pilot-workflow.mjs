import { open, readdir } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_WORKFLOW_BYTES = 64 * 1024
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/
const INPUT = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

export async function listWorkflows(directory) {
  if (!directory) return []
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    return entries
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => entry.name.slice(0, -5))
      .filter(name => NAME.test(name))
      .sort()
  } catch (err) {
    if (err?.code === 'ENOENT') return []
    throw err
  }
}

export async function loadWorkflow(directory, name) {
  if (!directory) throw new Error('需要配置 PILOT_WORKFLOW_DIR（或使用默认本地 workflows/ 目录）')
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('工作流名称仅支持字母、数字、连字符和下划线')
  const file = await open(join(directory, `${name}.json`), 'r')
  try {
    const { size } = await file.stat()
    if (size > MAX_WORKFLOW_BYTES) throw new Error('工作流文件超过 64 KiB')
    const buffer = Buffer.alloc(MAX_WORKFLOW_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > MAX_WORKFLOW_BYTES) throw new Error('工作流文件超过 64 KiB')
    return JSON.parse(buffer.toString('utf8', 0, length))
  } finally {
    await file.close()
  }
}

export function interpolateWorkflow(flow, inputs = {}) {
  if (flow?.version !== 1 || !Array.isArray(flow.actions) || !flow.actions.length || flow.actions.length > 20) {
    throw new Error('工作流须为版本 1 且包含 1 到 20 个动作')
  }
  const apply = (value, depth = 0) => {
    if (depth > 8) throw new Error('工作流参数嵌套过深')
    if (typeof value === 'string') return value.replace(INPUT, (_, key) => {
      if (!Object.hasOwn(inputs, key) || typeof inputs[key] !== 'string') throw new Error(`缺少工作流参数 ${key}`)
      return inputs[key]
    })
    if (Array.isArray(value)) return value.map(item => apply(item, depth + 1))
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, apply(item, depth + 1)]))
    return value
  }
  return {
    actions: flow.actions.map(({ method, params }) => {
      if (typeof method !== 'string' || !/^(?:Extension|Page)\.[A-Za-z]+$/.test(method)) throw new Error('工作流动作无效')
      return { method, params: apply(params || {}) }
    }),
    ...(Number.isInteger(flow.timeoutMs) ? { timeoutMs: flow.timeoutMs } : {}),
  }
}
