import { randomUUID } from 'node:crypto'
import { refusal } from '../receipt.js'

export const SNAPSHOT_TTL_MS = 120_000
export const SNAPSHOT_LIMIT = 16
export const RECENT_TTL_MS = 500

// Owns the AT-SPI snapshot table for one plugin instance. A snapshot binds the
// window identity, the observation filters and the exact node list that produced
// its element IDs. Anything that supersedes it removes or replaces the entry.
export function createSurface({ getWindow, requestAtspi, now = Date.now } = {}) {
  if (typeof getWindow !== 'function' || typeof requestAtspi !== 'function') {
    throw new Error('createSurface requires getWindow and requestAtspi functions.')
  }

  const snapshots = new Map()
  let recent = null

  function forget(wid) {
    snapshots.delete(wid)
    if (recent && (wid === undefined || recent.wid === wid)) recent = null
  }

  function invalidateRecent() {
    recent = null
  }

  function assertCurrent(args, snapshot = snapshots.get(args.wid)) {
    if (recent && args && recent.wid !== args.wid) recent = null
    if (!snapshot || snapshots.get(args.wid) !== snapshot || snapshot.id !== args.snapshot ||
        snapshot.expires <= now() || !snapshot.nodes[args.element - 1]) {
      throw refusal('Invalid or stale element. Observe the target window again.')
    }
    return snapshot
  }

  function sameWindow(a, b) {
    return !!a && !!b && a.generation === b.generation && a.pid === b.pid && a.title === b.title
  }

  async function resolve(args) {
    const snapshot = assertCurrent(args)
    const window = await getWindow(args.wid)
    assertCurrent(args, snapshot)
    if (!sameWindow(window, snapshot.window)) {
      recent = null
      throw refusal('The X11 window changed. Observe it again.')
    }
    return { snapshot, window, node: snapshot.nodes[args.element - 1] }
  }

  function remember(wid, { window, limit, query, nodes, includeIdentity = false }) {
    const id = randomUUID()
    if (snapshots.size >= SNAPSHOT_LIMIT) snapshots.delete(snapshots.keys().next().value)
    const targets = nodes.map(({ path, pid, name, role, actions }) => ({ path, pid, name, role, actions }))
    snapshots.set(wid, { id, nodes: targets, window, limit, query, expires: now() + SNAPSHOT_TTL_MS })
    const controls = nodes.map(({ path, pid, ...node }, index) => includeIdentity
      ? { id: index + 1, path, pid, ...node }
      : { id: index + 1, ...node })
    return { id, controls }
  }

  async function observe(request, signal) {
    const {
      wid, limit = 120, name, role, interactive, textLimit,
      includeIdentity = false, reuseRecent = false,
    } = request
    const key = `${limit}|${name ?? ''}|${role ?? ''}|${interactive ?? ''}|${textLimit ?? 0}|${includeIdentity ? 1 : 0}`
    if (recent && recent.wid !== wid) recent = null
    if (signal?.aborted) recent = null
    if (reuseRecent && recent && !signal?.aborted && recent.wid === wid && recent.key === key &&
        recent.expires > now()) {
      const snapshot = snapshots.get(wid)
      if (snapshot && snapshot.id === recent.snapshotId) {
        let window
        try {
          window = await getWindow(wid)
        } catch (error) {
          recent = null
          throw error
        }
        if (sameWindow(window, recent.window)) {
          const result = recent.result
          Object.defineProperty(result, 'reused', {
            value: true, enumerable: false, configurable: true,
          })
          recent = null
          return result
        }
      }
      recent = null
    }
    forget(wid)
    const window = await getWindow(wid)
    if (!window.pid || !window.title) return { missingIdentity: true }
    const clampedLimit = Math.max(1, Math.min(500, limit))
    const { nodes, scanned, truncated } = await requestAtspi({
      operation: 'observe', window, limit: clampedLimit, name, role, interactive, textLimit,
    }, signal)
    const { id, controls } = remember(wid, {
      window,
      limit: clampedLimit,
      query: { name, role, interactive },
      nodes,
      includeIdentity,
    })
    const result = { snapshot: id, controls, scanned, truncated }
    if (reuseRecent) {
      recent = { wid, key, window, snapshotId: id, result, expires: now() + RECENT_TTL_MS }
    }
    return result
  }

  return {
    forget,
    invalidateRecent,
    assertCurrent,
    sameWindow,
    resolve,
    remember,
    observe,
    snapshot: (wid) => snapshots.get(wid),
    size: () => snapshots.size,
  }
}
