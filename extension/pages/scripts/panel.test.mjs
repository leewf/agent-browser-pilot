import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  getTaskActions,
  getPreviewRestriction,
  normalizeTasks,
  requestTasks,
  requestTaskAction,
  requestPreview,
} from './panel-api.mjs'

const pixel = 'data:image/png;base64,iVBORw0KGgo='

const getManifest = async () => JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8'))

test('注册侧边栏和快捷键，保留 popup 且移除静态采集注入', async () => {
  const manifest = await getManifest()
  assert.equal(manifest.side_panel.default_path, 'pages/panel.html')
  assert.ok(manifest.permissions.includes('sidePanel'))
  assert.ok(manifest.permissions.includes('contextMenus'))
  assert.equal(manifest.commands['open-relay-panel'].suggested_key.default, 'Alt+Shift+Y')
  assert.equal(manifest.action.default_popup, 'pages/popup.html')
  assert.equal(manifest.content_scripts, undefined)
})

test('任务列表过滤空任务、重复 ID 和无效标签，保留可跟踪状态', () => {
  const [task, other] = normalizeTasks([
    null,
    { id: 'a', title: '整理资料', status: 'running', tabId: 7,
      tabs: [null, { tabId: 7, paused: false }, { tabId: 9, title: '待跟进', paused: true }, { tabId: 9 }],
      trace: [false, { at: 123, message: '切换到标签' }] },
    { id: 'a', title: '重复任务' },
    { id: 'b', status: 'bridging' },
    { title: '无标识' },
  ])
  assert.equal(task.title, '整理资料')
  assert.deepEqual(task.tabs.map((tab) => [tab.tabId, tab.paused]), [[7, false], [9, true]])
  assert.deepEqual(task.trace, [{ at: 123, message: '切换到标签' }])
  assert.equal(other.status, 'bridging')
  assert.equal(normalizeTasks([{ id: '' }]).length, 0)
})

test('可用操作以服务端为准，空列表禁用全部任务操作', () => {
  assert.deepEqual(getTaskActions({ status: 'running', availableActions: ['preview', 'unknown'] }), ['preview'])
  assert.deepEqual(getTaskActions({ status: 'running', availableActions: [] }), [])
})

test('旧响应可依据任务状态控制，未知状态保守处理', () => {
  assert.deepEqual(getTaskActions({ status: 'running' }), ['takeover', 'pause', 'stop', 'preview'])
  assert.deepEqual(getTaskActions({ status: 'paused' }), ['takeover', 'resume', 'stop', 'preview'])
  assert.deepEqual(getTaskActions({ status: 'completed' }), [])
  assert.deepEqual(getTaskActions({ status: 'unrecognized' }), [])
})

test('列表与控制请求使用公开的消息契约', async () => {
  const requests = []
  async function send(message) {
    requests.push(message)
    return message.action === 'list' ? { ok: true, tasks: [{ id: 'a' }] } : { ok: true }
  }
  assert.equal((await requestTasks(send))[0].id, 'a')
  await requestTaskAction(send, 'pause', 'a')
  assert.deepEqual(requests, [
    { type: 'relayTaskUi', action: 'list' },
    { type: 'relayTaskUi', action: 'pause', taskId: 'a' },
  ])
})

test('控制失败传递错误，非法动作不会发往后台', async () => {
  await assert.rejects(requestTaskAction(async () => ({ ok: false, error: '任务已停止' }), 'resume', 'a'), /任务已停止/)
  let calls = 0
  await assert.rejects(requestTaskAction(async () => { calls++ }, 'inject', 'a'))
  assert.equal(calls, 0)
  await assert.rejects(requestTasks(async () => ({ ok: true })), /任务列表/)
})

test('任务允许预览时，仍以所选标签的 HTTPS 和暂停状态为准', () => {
  const [task] = normalizeTasks([{ id: 'a', availableActions: ['preview'], tabId: 7,
    tabs: [
      { tabId: 7, url: 'https://example.com/primary', paused: true },
      { tabId: 9, url: 'https://example.com/secondary' },
      { tabId: 10, url: 'http://example.com/non-https' },
    ] }])
  assert.equal(getPreviewRestriction(task), '所选标签已暂停。')
  assert.equal(getPreviewRestriction(task, 9), '')
  assert.equal(getPreviewRestriction(task, 10), '预览仅适用于 HTTPS 页面。')
})

test('预览按需请求所选标签，省略标签时让后台选择主标签', async () => {
  const requests = []
  async function send(message) {
    requests.push(message)
    return { ok: true, dataUrl: pixel }
  }
  assert.equal(await requestPreview(send, 'a', 9), pixel)
  assert.equal(await requestPreview(send, 'a'), pixel)
  assert.deepEqual(requests, [
    { type: 'relayTaskUi', action: 'preview', taskId: 'a', tabId: 9 },
    { type: 'relayTaskUi', action: 'preview', taskId: 'a' },
  ])
})

test('预览拒绝远程地址、SVG 及无效数据 URL', async () => {
  for (const dataUrl of ['https://example.com/a.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,!!']) {
    await assert.rejects(requestPreview(async () => ({ ok: true, dataUrl }), 'a'), /预览图片/)
  }
})
