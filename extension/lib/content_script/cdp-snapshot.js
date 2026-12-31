/**
 * Extension.snapshot / Extension.getFrames — Semantic Accessibility Snapshot
 * with stable per-snapshot refs mapped to CDP backendDOMNodeId across frames.
 */

import { sendDebuggerCommand } from './helpers.js'

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
  'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'treeitem', 'spinbutton', 'slider',
])

const SEMANTIC_ROLES = new Set([
  'heading', 'dialog', 'alertdialog', 'alert', 'status', 'table', 'row',
  'columnheader', 'cell', 'tabpanel', 'img', 'StaticText', 'navigation',
  'main', 'form', 'region', 'tablist', 'menu', 'toolbar',
])

const STATE_KEYS = ['disabled', 'expanded', 'selected', 'checked', 'focused', 'required', 'readonly', 'invalid', 'level']

const _tabRefMaps = new Map()

function getPropMap(node) {
  const map = {}
  if (!Array.isArray(node?.properties)) return map
  for (const prop of node.properties) {
    if (!prop?.name) continue
    map[prop.name] = prop.value?.value
  }
  return map
}

function formatStates(propMap) {
  const parts = []
  for (const key of STATE_KEYS) {
    const val = propMap[key]
    if (val === undefined || val === false || val === '' || val === null) continue
    if (val === true) parts.push(key)
    else parts.push(`${key}=${val}`)
  }
  return parts
}

/**
 * Build a compact indented accessibility snapshot from one or more frame AX trees.
 * Pure function (directly unit-testable in Node without Chrome APIs).
 *
 * @param {Array<{ frameId?: string, frameUrl?: string, isMain?: boolean, nodes: Array<any> }>} frameTrees
 * @param {{ interactiveOnly?: boolean, maxNodes?: number }} [opts]
 */
export function buildCompactSnapshot(frameTrees, opts = {}) {
  const interactiveOnly = opts.interactiveOnly === true
  const maxNodes = Math.min(1000, Math.max(10, Number(opts.maxNodes) || 300))

  const lines = []
  const refs = []
  const refMap = new Map()
  let refSeq = 1
  let totalNodes = 0

  for (const ft of frameTrees) {
    const nodes = Array.isArray(ft?.nodes) ? ft.nodes : []
    totalNodes += nodes.length
    if (nodes.length === 0) continue

    const byId = new Map()
    const hasParent = new Set()
    for (const node of nodes) {
      byId.set(node.nodeId, node)
      if (Array.isArray(node.childIds)) {
        for (const cid of node.childIds) hasParent.add(cid)
      }
    }

    const roots = nodes.filter((n) => !hasParent.has(n.nodeId))
    const startDepth = ft.isMain === false ? 1 : 0
    if (ft.isMain === false && refs.length < maxNodes) {
      lines.push(`[frame: ${ft.frameUrl || ft.frameId || 'subframe'}]`)
    }

    const visited = new Set()
    const walk = (node, depth) => {
      if (!node || visited.has(node.nodeId) || refs.length >= maxNodes) return
      visited.add(node.nodeId)

      const role = node.role?.value || ''
      const children = Array.isArray(node.childIds)
        ? node.childIds.map((cid) => byId.get(cid)).filter(Boolean)
        : []

      if (node.ignored || role === 'InlineTextBox' || role === 'LineBreak') {
        for (const child of children) walk(child, depth)
        return
      }

      const name = String(node.name?.value || '').trim().replace(/\s+/g, ' ').slice(0, 120)
      const rawVal = node.value?.value
      const value = rawVal !== undefined && rawVal !== null && rawVal !== ''
        ? String(rawVal).trim().slice(0, 120)
        : ''
      const propMap = getPropMap(node)
      const states = formatStates(propMap)
      const isInteractive = INTERACTIVE_ROLES.has(role)
      const isSemantic = SEMANTIC_ROLES.has(role)
      const shouldFlatten = role === 'RootWebArea' || role === 'none' || role === 'generic' || role === 'paragraph'

      let emit = false
      if (!shouldFlatten) {
        if (interactiveOnly) emit = isInteractive
        else emit = isInteractive || (isSemantic && (name !== '' || value !== '' || states.length > 0))
      }

      // 避免容器行无意义重复打印（如 button 内部纯 StaticText 且文本完全等于 button name）
      if (emit && role === 'StaticText' && !name) emit = false

      if (emit) {
        const backendNodeId = typeof node.backendDOMNodeId === 'number' ? node.backendDOMNodeId : null
        let ref = null
        if (backendNodeId !== null && (isInteractive || !interactiveOnly)) {
          ref = `ax${refSeq++}`
          refMap.set(ref, { backendNodeId, frameId: ft.frameId || null, role, name })
          const entry = { ref, role, name, backendNodeId, frameId: ft.frameId || null }
          if (value !== '') entry.value = value
          if (states.length > 0) entry.states = states
          refs.push(entry)
        } else if (interactiveOnly) {
          emit = false
        }

        if (emit) {
          const indent = '  '.repeat(Math.min(depth, 10))
          const tokens = [`${indent}- ${role}`]
          if (name !== '') tokens.push(`"${name}"`)
          if (value !== '' && value !== name) tokens.push(`value="${value}"`)
          if (ref) tokens.push(`[ref=${ref}]`)
          for (const st of states) tokens.push(`[${st}]`)
          lines.push(tokens.join(' '))
        }
      }

      const nextDepth = emit ? depth + 1 : depth
      for (const child of children) walk(child, nextDepth)
    }

    for (const root of roots) walk(root, startDepth)
  }

  return {
    tree: lines.join('\n'),
    refs,
    refMap,
    totalNodes,
  }
}

export function resolveRef(tabId, ref) {
  const map = _tabRefMaps.get(tabId)
  if (!map || !ref) return null
  return map.get(String(ref).trim()) || null
}

export function clearTabRefs(tabId) {
  _tabRefMaps.delete(tabId)
}

export function clearAllRefs() {
  _tabRefMaps.clear()
}

function flattenFrameTree(node, parentId = null, out = []) {
  const frame = node?.frame
  if (frame?.id) {
    out.push({
      frameId: frame.id,
      parentId,
      name: frame.name || '',
      url: frame.url || '',
      securityOrigin: frame.securityOrigin || '',
      isMain: parentId === null,
    })
  }
  if (Array.isArray(node?.childFrames)) {
    for (const child of node.childFrames) {
      flattenFrameTree(child, frame?.id || parentId, out)
    }
  }
  return out
}

export async function extGetFrames(tabId) {
  const res = await sendDebuggerCommand(tabId, 'Page.getFrameTree')
  const frames = flattenFrameTree(res?.frameTree)
  return { frames, count: frames.length }
}

export async function extSnapshot(tabId, params = {}) {
  const includeFrames = params.includeFrames !== false
  const targetFrameId = typeof params.frameId === 'string' && params.frameId.trim()
    ? params.frameId.trim()
    : null

  let frames = []
  try {
    const ft = await sendDebuggerCommand(tabId, 'Page.getFrameTree')
    frames = flattenFrameTree(ft?.frameTree)
  } catch { /* single-frame fallback */ }

  let targetFrames
  if (targetFrameId) {
    const matched = frames.find((f) => f.frameId === targetFrameId)
    targetFrames = [matched || { frameId: targetFrameId, url: '', isMain: false }]
  } else if (includeFrames && frames.length > 0) {
    targetFrames = frames
  } else {
    targetFrames = [{ frameId: frames[0]?.frameId || null, url: frames[0]?.url || '', isMain: true }]
  }

  const settled = await Promise.allSettled(
    targetFrames.map(async (f) => {
      const axParams = f.frameId && (targetFrameId || !f.isMain) ? { frameId: f.frameId } : {}
      const res = await sendDebuggerCommand(tabId, 'Accessibility.getFullAXTree', axParams)
      return {
        frameId: f.frameId || null,
        frameUrl: f.url || '',
        isMain: f.isMain !== false,
        nodes: res?.nodes || [],
      }
    }),
  )

  const frameTrees = []
  for (const item of settled) {
    if (item.status === 'fulfilled') frameTrees.push(item.value)
  }

  const { tree, refs, refMap, totalNodes } = buildCompactSnapshot(frameTrees, {
    interactiveOnly: params.interactiveOnly === true,
    maxNodes: params.maxNodes,
  })
  _tabRefMaps.set(tabId, refMap)

  const mainFrame = frames[0]
  return {
    tree,
    refs,
    refCount: refs.length,
    frameCount: frameTrees.length,
    totalNodes,
    url: mainFrame?.url || '',
  }
}
