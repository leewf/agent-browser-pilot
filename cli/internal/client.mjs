export function createBridgeClient({ base, token = '', request = fetch } = {}) {
  const url = new URL(base || 'http://127.0.0.1:9236')
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Bridge 地址必须是无凭据、查询或片段的 HTTP(S) URL')
  }
  const root = url.href.replace(/\/$/, '')

  async function call(path, { body, signal, timeoutMs = 35_000 } = {}) {
    const headers = { Accept: 'application/json' }
    if (token) headers['X-Bridge-Token'] = token
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(new Error('Bridge 请求超时')), timeoutMs)
    const abort = () => controller.abort(signal.reason)
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
    try {
      const response = await request(`${root}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok || !payload || payload.ok === false) {
        const err = new Error(payload?.error?.message || payload?.error || `Bridge HTTP ${response.status}`)
        err.code = payload?.code || payload?.error?.code || response.headers.get('X-Bridge-Error-Code')
        throw err
      }
      return payload
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', abort)
    }
  }

  async function cdp(method, params = {}, route = {}, options) {
    const { sessionId, taskId, instanceId } = route
    const { result } = await call('/cdp', {
      ...options,
      body: { method, params, sessionId, taskId, instanceId },
    })
    return result
  }

  return { call, cdp }
}
