// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Count routes to distinct participants that share no vertex beyond the
// viewer. A shared cut vertex can make many first hops one source of access.
// This describes connectivity. People behind different keys may coordinate.
import { reasons } from './fields.js'

function connect(graph, from, to, capacity) {
  const edge = { to, left: capacity, capacity, reverse: graph[to].length }
  const back = { to: from, left: 0, capacity: 0, reverse: graph[from].length }
  graph[from].push(edge)
  graph[to].push(back)
}
function augment(graph, source, sink) {
  const queue = [source]
  const via = new Int32Array(graph.length).fill(-1)
  via[source] = -2
  for (const v of queue) {
    for (const edge of graph[v]) {
      if (!edge.left || via[edge.to] !== -1) continue
      via[edge.to] = edge.reverse
      if (edge.to !== sink) {
        queue.push(edge.to)
        continue
      }
      for (let at = sink; at !== source;) {
        const back = graph[at][via[at]]
        back.left++
        graph[back.to][back.reverse].left--
        at = back.to
      }
      return null
    }
  }
  return via
}

export function separatePaths(net, viewer, participants, { omit, limit = 4 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16)
    throw Error('Choose a route limit from 1 to 16.')
  const allowed = net.paths(viewer, omit)
  const targets = new Set()
  for (const id of participants) if (id !== viewer && allowed.has(id)) targets.add(id)
  if (!targets.size) return { paths: [], cut: [], more: false }

  // Split each reachable vertex into two, with unit capacity between them.
  // All other arcs exceed the search limit. Any finite minimum cut found
  // before truncation therefore consists solely of actual people.
  const vertices = [...allowed.keys()]
  const index = new Map(vertices.map((id, i) => [id, i * 2]))
  const start = index.get(viewer) + 1,
    sink = vertices.length * 2
  const graph = Array.from({ length: sink + 1 }, () => [])
  for (const [id, incoming] of index) {
    const out = incoming + 1
    if (id !== viewer) connect(graph, incoming, out, 1)
    // A path traversing another reporter can always stop at that reporter.
    if (targets.has(id)) {
      connect(graph, out, sink, limit + 1)
      continue
    }
    for (const peer of [...net.edges.get(id)].sort()) {
      if (peer !== viewer && index.has(peer)) connect(graph, out, index.get(peer), limit + 1)
    }
  }
  let flow = 0,
    residual
  while (flow <= limit) {
    residual = augment(graph, start, sink)
    if (residual) break
    flow++
  }
  const paths = []
  for (const edge of graph[start]) {
    if (paths.length === limit) break
    if (!edge.capacity || edge.left === edge.capacity) continue
    const path = [viewer]
    let incoming = edge.to
    while (incoming !== sink) {
      path.push(vertices[incoming / 2])
      const next = graph[incoming + 1].find((item) => item.capacity > item.left)
      if (!next || path.length > vertices.length) throw Error('Inconsistent route index.')
      incoming = next.to
    }
    paths.push(path)
  }
  const cut = []
  if (residual)
    for (const [id, i] of index)
      if (id !== viewer && residual[i] !== -1 && residual[i + 1] === -1) cut.push(id)
  return { paths, cut, more: flow > limit }
}

// Group by reason. The same author can have only one active report on a
// given subject. The viewer's own statement is never independent evidence.
export function reviewIndex(net, viewer) {
  const seen = net.paths(viewer)
  const index = new Map()
  for (const report of net.reports.values()) {
    const { author, to, reason } = report
    if (!seen.has(author) || !seen.has(to) || !reasons.includes(reason)) continue
    const latest = net.choices.get(author + '/report/' + to)
    if (!latest || latest.body.reason !== reason) continue
    const entries = index.get(to) ?? []
    entries.push({ id: latest.id, time: latest.time, author, to, reason })
    index.set(to, entries)
  }
  for (const entries of index.values())
    entries.sort((a, b) => b.time - a.time || (a.id < b.id ? -1 : 1))
  return index
}

export function reportPaths(net, viewer, subject, reason, limit = 4) {
  if (!reasons.includes(reason)) throw Error('Choose one report reason.')
  if (!net.paths(viewer).has(subject)) return { paths: [], cut: [], more: false }
  const reporters = []
  for (const r of net.reports.values())
    if (r.to === subject && r.reason === reason && r.author !== viewer) reporters.push(r.author)
  return separatePaths(net, viewer, reporters, { omit: subject, limit })
}
