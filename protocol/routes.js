// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Keep one predecessor per reachable vertex. A chain of N people no longer
// materializes N copies of increasingly long paths just to check membership.
const routes = new WeakMap()
export function invalidate(net) {
  routes.delete(net)
}
function breadthFirst(net, root, omit) {
  const parent = new Map(),
    first = new Map(),
    distance = new Map()
  if (net.people.has(root) && root !== omit && !net.forks.has(root)) {
    parent.set(root, null)
    distance.set(root, 0)
  }
  for (const id of parent.keys()) {
    for (const peer of [...net.edges.get(id)].sort()) {
      if (parent.has(peer) || peer === omit || net.blocked(root, peer)) continue
      parent.set(peer, id)
      first.set(peer, id === root ? peer : first.get(id))
      distance.set(peer, distance.get(id) + 1)
    }
  }
  const view = {
    size: parent.size,
    has: (id) => parent.has(id),
    keys: () => parent.keys(),
    distance: (id) => distance.get(id),
    firstHop: (id) => first.get(id),
    get(id) {
      if (!parent.has(id)) return
      const path = []
      for (let k = id; k !== null; k = parent.get(k)) path.push(k)
      return path.reverse()
    },
    *entries() {
      for (const k of parent.keys()) yield [k, view.get(k)]
    },
    *values() {
      for (const k of parent.keys()) yield view.get(k)
    },
    forEach(fn, context) {
      for (const k of parent.keys()) fn.call(context, view.get(k), k, view)
    },
    [Symbol.iterator]() {
      return view.entries()
    },
  }
  return Object.freeze(view)
}
function index(net, root) {
  let cache = routes.get(net)
  if (!cache) routes.set(net, (cache = new Map()))
  let result = cache.get(root)
  if (result) {
    cache.delete(root)
    cache.set(root, result)
    return result
  }
  // Bound retained memory even when a reader requests every possible viewpoint.
  if (cache.size >= 8) cache.delete(cache.keys().next().value)
  result = { paths: breadthFirst(net, root) }
  cache.set(root, result)
  return result
}
export function paths(net, root, omit) {
  return omit === undefined ? index(net, root).paths : breadthFirst(net, root, omit)
}

// Iterative depth-first low links on the viewer's permitted subgraph. A
// subtree whose lowest back edge ends at its parent or below has no way
// to get to the root if that parent disappears.
function separators(net, root, visible) {
  const discovered = new Map([[root, 0]]),
    low = new Map([[root, 0]]),
    parent = new Map()
  const stack = [{ id: root, peers: net.edges.get(root).values() }]
  const cuts = new Set()
  while (stack.length) {
    const { id, peers } = stack.at(-1)
    const next = peers.next()
    if (next.done) {
      stack.pop()
      const p = parent.get(id)
      if (p === undefined) continue
      if (p !== root && low.get(id) >= discovered.get(p)) cuts.add(id)
      low.set(p, Math.min(low.get(p), low.get(id)))
    } else {
      const peer = next.value
      if (peer === parent.get(id) || !visible.has(peer)) continue
      if (discovered.has(peer)) {
        low.set(id, Math.min(low.get(id), discovered.get(peer)))
      } else {
        parent.set(peer, id)
        discovered.set(peer, discovered.size)
        low.set(peer, discovered.get(peer))
        stack.push({ id: peer, peers: net.edges.get(peer).values() })
      }
    }
  }
  // Index only the nearest required intermediary, then follow those links.
  const nearest = new Map()
  for (const id of discovered.keys()) {
    const p = parent.get(id)
    if (p !== undefined) nearest.set(id, cuts.has(id) ? p : nearest.get(p))
  }
  return nearest
}
export function gateways(net, root, subject) {
  const data = index(net, root)
  if (!data.paths.has(subject) || subject === root) return []
  data.nearest ??= separators(net, root, data.paths)
  const path = []
  for (let id = data.nearest.get(subject); id !== undefined; id = data.nearest.get(id))
    path.push(id)
  return path.reverse()
}
