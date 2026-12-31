import assert from 'node:assert/strict'
import test from 'node:test'
import { filterMatchingTabPermissions } from '../extension/lib/cdp/tabs/manager.js'

test('filterMatchingTabPermissions 仅恢复同 tabId 且同 origin 的授权并剔除失效项', () => {
  const saved = [
    { tabId: 1, origin: 'https://testhub.zhuoyan-scm.com' },
    { tabId: 2, origin: 'https://old.example.com' },
    { tabId: 3, origin: 'https://closed.example.com' },
    4,
  ]
  const live = [
    { id: 1, url: 'https://testhub.zhuoyan-scm.com/bms/receivables/b2c-billing' },
    { id: 2, url: 'https://other.example.com/home' },
    { id: 4, url: 'https://syounggroup.feishu.cn/sheets/abc' },
  ]

  const { matchedIds, validEntries } = filterMatchingTabPermissions(saved, live)
  assert.deepEqual(matchedIds, [1, 4])
  assert.deepEqual(validEntries, [
    { tabId: 1, origin: 'https://testhub.zhuoyan-scm.com' },
    { tabId: 4, origin: 'https://syounggroup.feishu.cn' },
  ])
})
