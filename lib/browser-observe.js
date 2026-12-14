import { randomUUID } from 'node:crypto'
import { refusal } from './receipt.js'

const states = new Set(['checked', 'disabled', 'editable', 'expanded', 'focused', 'pressed',
  'readonly', 'required', 'selected', 'focusable', 'multiselectable'])
const roles = new Set(['button', 'checkbox', 'combobox', 'link', 'listbox', 'menuitem',
  'option', 'radio', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'textbox', 'treeitem'])

function stale() {
  return refusal('STALE_REF: run cua_browser_observe again before acting.')
}

async function mainFrame(c) {
  const { frameTree } = await c.send('Page.getFrameTree')
  const { id, loaderId } = frameTree.frame
  if (!id || !loaderId) throw stale()
  return { id, loaderId }
}

function sameFrame(a, b) {
  return a.id === b.id && a.loaderId === b.loaderId
}

function describe(node) {
  const role = node.role?.value
  if (node.ignored || !node.backendDOMNodeId || !role) return null
  const state = {}
  for (const { name, value } of node.properties || []) {
    if (states.has(name)) state[name] = value.value
  }
  if (!roles.has(role) && !(role === 'generic' && state.focusable)) return null
  // AX value, description and name sources can contain entered text. Never return them.
  return { role, name: (node.name?.value || '').slice(0, 200), state }
}

// Backend node IDs survive CDP reconnection, unlike Runtime object IDs.
export function browserRefs() {
  const snapshots = new Map()
  async function observe(c, limit = 100) {
    const frame = await mainFrame(c)
    const { nodes } = await c.send('Accessibility.getFullAXTree', { frameId: frame.id })
    if (!sameFrame(frame, await mainFrame(c))) throw stale()
    const controls = []
    const refs = new Map()
    const targetId = c.target.id
    let truncated = false
    for (const node of nodes) {
      if (node.frameId && node.frameId !== frame.id) continue
      const item = describe(node)
      if (!item) continue
      if (controls.length >= limit) { truncated = true; break }
      const ref = randomUUID()
      refs.set(ref, { backendNodeId: node.backendDOMNodeId, role: item.role, name: node.name?.value })
      controls.push({ ref, ...item })
    }
    const key = c.port + ':' + targetId
    snapshots.delete(key)
    if (snapshots.size >= 16) snapshots.delete(snapshots.keys().next().value)
    snapshots.set(key, { targetId, port: c.port, frame, refs, expires: Date.now() + 120000 })
    return { targetId, controls, truncated }
  }

  function lookup(args) {
    for (const snapshot of snapshots.values()) {
      const node = snapshot.refs.get(args.ref)
      if (!node) continue
      if (snapshot.expires <= Date.now() ||
          (args.port !== undefined && args.port !== snapshot.port) ||
          (args.targetId !== undefined && args.targetId !== snapshot.targetId)) throw stale()
      return { snapshot, node }
    }
    throw stale()
  }

  async function resolve(c, args) {
    const { snapshot, node } = lookup(args)
    if (c.target.id !== snapshot.targetId || c.port !== snapshot.port ||
        (args.tab && !c.target.url.toLowerCase().includes(args.tab.toLowerCase())) ||
        !sameFrame(snapshot.frame, await mainFrame(c))) throw stale()
    const { backendNodeId } = node
    try {
      const { nodes } = await c.send('Accessibility.getPartialAXTree', { backendNodeId, fetchRelatives: false })
      const current = nodes.find(n => n.backendDOMNodeId === backendNodeId)
      const item = current && describe(current)
      if (!item || item.role !== node.role || current.name?.value !== node.name) throw stale()
      const { object } = await c.send('DOM.resolveNode', { backendNodeId })
      if (!object?.objectId || object.subtype !== 'node' || lookup(args).snapshot !== snapshot) throw stale()
      return { objectId: object.objectId }
    } catch {
      c.signal?.throwIfAborted()
      throw stale()
    }
  }
  return { observe, lookup, resolve }
}
