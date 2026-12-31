import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { interpolateWorkflow, loadWorkflow } from '../addons/workflow/pilot-workflow.mjs'

const require = createRequire(new URL('../package.json', import.meta.url))
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')

test('MCP exposes namespaced tools and forwards task routing through the Bridge', async t => {
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ path: req.url, token: req.headers['x-bridge-token'], body: JSON.parse(body || '{}') })
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ ok: true, result: { elements: [{ ref: 'r1', name: '查询' }] } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const client = new Client({ name: 'relay-test', version: '1.0.0' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../cli/pilot-cli.mjs', import.meta.url)), 'mcp', '--no-auto-start'],
    env: { PILOT_BASE: `http://127.0.0.1:${server.address().port}`, PILOT_TOKEN: 'test-token' },
  })
  t.after(() => client.close())
  await client.connect(transport)
  const { tools } = await client.listTools()
  const names = new Set(tools.map(tool => tool.name))
  for (const expected of [
    'browser_snapshot',
    'browser_instances',
    'browser_wait_event',
    'browser_workflows',
    'browser_run_workflow',
    'browser_screencast_start',
    'browser_screencast_stop',
  ]) {
    assert.ok(names.has(expected), `缺少 MCP 工具: ${expected}`)
  }
  const result = await client.callTool({ name: 'browser_snapshot', arguments: {
    taskId: 'sample', instanceId: 'browser-1', targetId: 'tab-1', epoch: 2, params: { maxElements: 10 },
  } })
  assert.equal(result.isError, undefined)
  assert.deepEqual(JSON.parse(result.content[0].text), { elements: [{ ref: 'r1', name: '查询' }] })
  assert.deepEqual(requests, [{ path: '/cdp', token: 'test-token', body: {
    method: 'Extension.snapshot', taskId: 'sample', instanceId: 'browser-1',
    params: { maxElements: 10, targetId: 'tab-1', epoch: 2 },
  } }])
})

test('workflow substitutes input strings only inside action parameters', () => {
  const flow = { version: 1, actions: [{ method: 'Extension.input', params: { selector: '#query', text: '${keyword}' } }] }
  assert.deepEqual(interpolateWorkflow(flow, { keyword: '带引号 " 和 ${other}' }), {
    actions: [{ method: 'Extension.input', params: { selector: '#query', text: '带引号 " 和 ${other}' } }],
  })
  assert.throws(() => interpolateWorkflow(flow, {}), /缺少工作流参数 keyword/)
  assert.throws(() => interpolateWorkflow({ version: 1, actions: [{ method: '${method}' }] }, { method: 'Extension.input' }), /动作无效/)
})

test('workflow cannot select a path outside the configured directory', async () => {
  await assert.rejects(loadWorkflow('.', '../other'), /工作流名称/)
})
