import assert from 'node:assert/strict'
import test from 'node:test'
import { createScreencast } from '../extension/lib/cdp/screencast.js'
import { createTaskRegistry } from '../extension/lib/cdp/tasks.js'

function fixture(url = 'https://test.example/') {
  const commands = []
  const events = []
  const tasks = createTaskRegistry()
  tasks.register({ taskId: 't1' })
  const state = tasks.bind({ taskId: 't1', tabId: 1, url })
  const previews = createScreencast({
    tasks,
    tabManager: { get: () => ({ url, sessionId: 's1', targetId: 'page1' }) },
    send: event => events.push(event),
    chromeApi: {
      tabs: { get: async () => ({ url }) },
      debugger: { sendCommand: async (_, method, params) => { commands.push([method, params]) } },
    },
  })
  return { previews, state, tasks, commands, events }
}

test('preview ACKs dropped frames and stops only the matching lease', async t => {
  const { previews, state, tasks, commands, events } = fixture()
  t.after(() => previews.stopAll())
  const opened = await previews.start(1, { previewId: 'lease1', maxFps: 1 }, state, 's1')
  assert.deepEqual(opened, { previewId: 'lease1', tabId: 1, sessionId: 's1', targetId: 'page1', epoch: state.epoch })
  previews.frame({ tabId: 1 }, { sessionId: 1, data: 'frame' })
  previews.frame({ tabId: 1 }, { sessionId: 2, data: 'frame' })
  assert.equal(events.length, 1)
  assert.equal(commands.filter(([method]) => method === 'Page.screencastFrameAck').length, 2)
  assert.equal((await previews.stopLease(1, 'lease1', 'other-task')).stopped, false)
  tasks.takeOver(1)
  assert.equal((await previews.stopLease(1, 'lease1', 't1')).stopped, true)
  assert.equal((await previews.stopLease(1, 'lease1', 't1')).stopped, false)
  assert.equal(commands.filter(([method]) => method === 'Page.stopScreencast').length, 1)
})

test('insecure task targets cannot start a screen preview', async () => {
  const { previews, state, commands } = fixture('http://test.example/')
  await assert.rejects(previews.start(1, { previewId: 'lease-http' }, state), /PREVIEW_UNAVAILABLE/)
  assert.deepEqual(commands, [])
})
