// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { paths } from './routes.js'

// Among the people the viewer can reach, remove just the viewer. Every
// remaining component is entered through one or more of their direct links.
// This measures loss of a first edge, not removal of an intermediary.
export function circles(net, viewer) {
  const visible = net.paths(viewer)
  const found = new Set([viewer]),
    groups = [],
    distances = new Map()
  let safe = 0,
    edges = 0,
    triangles = 0
  for (const person of visible.keys()) {
    if (found.has(person)) continue
    const members = [person],
      direct = [],
      nearby = []
    found.add(person)
    for (const id of members) {
      const hops = visible.distance(id)
      if (hops === 1) direct.push(id)
      if (hops === 2) nearby.push(id)
      distances.set(hops, 1 + (distances.get(hops) ?? 0))
      for (const peer of net.edges.get(id)) {
        if (!visible.has(peer)) continue
        if (peer === viewer || peer > id) edges++
        if (hops === 1 && visible.distance(peer) === 1 && peer > id) triangles++
        if (found.has(peer)) continue
        found.add(peer)
        members.push(peer)
      }
    }
    if (direct.length > 1) safe += members.length
    groups.push({ direct: direct.sort(), nearby: nearby.sort(), members: members.sort() })
  }
  return {
    groups,
    distances,
    edges,
    triangles,
    alternative: safe,
    total: Math.max(0, visible.size - 1),
  }
}

// Preview only. Never install an unsigned change into the network or let
// these results stand in for the live checks at send and read time.
export function previewCut(net, viewer, peer, block, groups = []) {
  if (
    viewer === peer ||
    !net.people.has(viewer) ||
    !net.people.has(peer) ||
    typeof block !== 'boolean'
  )
    throw Error('Choose a different profile.')
  const before = net.paths(viewer)
  const shadow = {
    people: net.people,
    forks: net.forks,
    edges: new Map(net.edges),
    blocked(a, b) {
      if ((a === viewer && b === peer) || (a === peer && b === viewer))
        return block || net.blocks.has(peer + '/' + viewer) || net.forks.has(a) || net.forks.has(b)
      return net.blocked(a, b)
    },
  }
  for (const [a, b] of [
    [viewer, peer],
    [peer, viewer],
  ]) {
    const list = new Set(net.edges.get(a))
    list.delete(b)
    shadow.edges.set(a, list)
  }
  const after = paths(shadow, viewer)
  const lost = [],
    gained = [],
    closed = [],
    opened = []
  for (const id of before.keys()) if (!after.has(id)) lost.push(id)
  for (const id of after.keys()) if (!before.has(id)) gained.push(id)
  const mutual = after.has(peer) && paths(shadow, peer).has(viewer)
  for (const members of groups) {
    if (!members.includes(viewer) || members.length < 2 || new Set(members).size !== members.length)
      continue
    const prior = net.canConverse(members)
    const next = members.every((id) => {
      const routes = paths(shadow, id)
      return members.every((k) => routes.has(k))
    })
    if (prior && !next) closed.push(members.slice())
    if (!prior && next) opened.push(members.slice())
  }
  return { lost, gained, closed, opened, mutual, path: after.get(peer) ?? null }
}
