import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCompactSnapshot } from '../extension/lib/content_script/cdp-snapshot.js'

test('buildCompactSnapshot 过滤 ignored/generic 节点并保留语义状态与 ref', () => {
  const { tree, refs, refMap, totalNodes } = buildCompactSnapshot([
    {
      frameId: 'main-1',
      frameUrl: 'https://example.com/list',
      isMain: true,
      nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '3', '4', '5'] },
        { nodeId: '2', ignored: true, role: { value: 'generic' }, childIds: [] },
        { nodeId: '3', role: { value: 'generic' }, childIds: ['6'] },
        { nodeId: '6', role: { value: 'button' }, name: { value: '查询' }, backendDOMNodeId: 101, childIds: [] },
        {
          nodeId: '4',
          role: { value: 'combobox' },
          name: { value: '费用归属' },
          value: { value: '全部' },
          backendDOMNodeId: 102,
          properties: [
            { name: 'disabled', value: { value: true } },
            { name: 'expanded', value: { value: false } },
          ],
          childIds: [],
        },
        { nodeId: '5', role: { value: 'heading' }, name: { value: '账单列表' }, backendDOMNodeId: 103, properties: [{ name: 'level', value: { value: 2 } }], childIds: [] },
      ],
    },
  ])

  assert.equal(totalNodes, 6)
  assert.equal(refs.length, 3)
  assert.equal(refMap.get('ax1').backendNodeId, 101)
  assert.equal(refMap.get('ax2').backendNodeId, 102)
  assert.match(tree, /- button "查询" \[ref=ax1\]/)
  assert.match(tree, /- combobox "费用归属" value="全部" \[ref=ax2\] \[disabled\]/)
  assert.match(tree, /- heading "账单列表" \[ref=ax3\] \[level=2\]/)
  assert.doesNotMatch(tree, /generic|RootWebArea/)
})

test('buildCompactSnapshot 支持 interactiveOnly 与多 frame 标记', () => {
  const { tree, refs } = buildCompactSnapshot([
    {
      frameId: 'main-1',
      frameUrl: 'https://example.com/',
      isMain: true,
      nodes: [
        { nodeId: '1', role: { value: 'heading' }, name: { value: 'Title' }, backendDOMNodeId: 10, childIds: [] },
      ],
    },
    {
      frameId: 'sub-2',
      frameUrl: 'https://example.com/embed',
      isMain: false,
      nodes: [
        { nodeId: '2', role: { value: 'textbox' }, name: { value: '单号' }, backendDOMNodeId: 20, childIds: [] },
      ],
    },
  ], { interactiveOnly: true })

  assert.equal(refs.length, 1)
  assert.equal(refs[0].frameId, 'sub-2')
  assert.match(tree, /\[frame: https:\/\/example\.com\/embed\]/)
  assert.match(tree, /- textbox "单号" \[ref=ax1\]/)
  assert.doesNotMatch(tree, /Title/)
})
