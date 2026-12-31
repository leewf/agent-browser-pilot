/**
 * 零依赖 .env 解析工具（供 pilot-bridge.mjs、pilot-mcp.mjs 与 pilot-cli.mjs 复用）。
 */

import { existsSync, readFileSync } from 'node:fs'

function parseEnvFile(filePath) {
  if (!existsSync(filePath)) return {}
  const env = {}
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx < 1) continue
    const key = trimmed.slice(0, eqIdx).trim()
    let val = trimmed.slice(eqIdx + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    env[key] = val
  }
  return env
}

/**
 * 按顺序合并多个 .env 文件，后者覆盖前者。
 */
export function loadEnvFiles(paths) {
  const merged = {}
  for (const filePath of paths) {
    Object.assign(merged, parseEnvFile(filePath))
  }
  return merged
}

export function createEnvGetter(dotEnv) {
  return function getEnv(key, fallback = '') {
    return process.env[key] || dotEnv[key] || fallback
  }
}
