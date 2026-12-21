// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { id, matches } from './fields.js'
import { paths } from './routes.js'
import { separatePaths } from './review.js'
import { challenge, readRequest } from './membership.js'

// Local policy on verified data. Never drop the underlying links to apply
// a time window. Exclusions still come from the viewer's current graph.
function recent(net, root, since) {
  if (!since) return net
  const edges = new Map()
  for (const key of net.paths(root).keys()) {
    const neighbors = new Set()
    for (const peer of net.edges.get(key))
      if (net.checked.get(key + '/' + peer) >= since) neighbors.add(peer)
    edges.set(key, neighbors)
  }
  const view = { people: net.people, forks: net.forks, edges, blocked: (a, b) => net.blocked(a, b) }
  view.paths = (from, omit) => paths(view, from, omit)
  return view
}

// The direct edge counts once. Any other path must reach one of the
// subject's distinct neighbors without visiting the subject itself.
// The end vertices may be shared, all internal vertices are disjoint.
export function connectionPaths(net, root, subject, { since = 0, limit = 4 } = {}) {
  if (!Number.isSafeInteger(since) || since < 0) throw Error('Choose a valid confirmation cutoff.')
  if (!Number.isInteger(limit) || limit < 1 || limit > 16)
    throw Error('Choose a path limit from 1 to 16.')
  const known = net.paths(root).distance(subject) ?? null
  const result = { hops: known, qualifyingHops: null, paths: [], more: false }
  if (known === null || known === 0) return result
  const view = recent(net, root, since)
  result.qualifyingHops = view.paths(root).distance(subject) ?? null
  if (result.qualifyingHops === null) return result
  const neighbors = view.edges.get(subject)
  if (neighbors.has(root)) result.paths.push([root, subject])
  const rest = separatePaths(view, root, neighbors, { omit: subject, limit })
  for (const path of rest.paths) result.paths.push([...path, subject])
  result.more = rest.more || result.paths.length > limit
  result.paths.length = Math.min(limit, result.paths.length)
  return result
}

const positive = (n) => Number.isSafeInteger(n) && n > 0
export function connectionPolicy(input) {
  if (
    !matches(
      input,
      { root: id },
      {
        minimum: (n) => positive(n) && n <= 16,
        days: (n) => n === null || (positive(n) && n <= 3650),
      },
    )
  )
    throw Error('Choose a root key, one to sixteen paths and an optional number of days.')
  return Object.freeze({ root: input.root, minimum: input.minimum ?? 1, days: input.days ?? null })
}
export function evaluateConnection(net, subject, policy, now = Date.now()) {
  const { root, minimum, days } = connectionPolicy(policy)
  if (!id(subject) || !Number.isSafeInteger(now) || now < 0)
    throw Error('Check the profile and clock.')
  const since = days === null ? 0 : Math.max(0, now - days * 86400000)
  const { hops, qualifyingHops, paths } = connectionPaths(net, root, subject, {
    since,
    limit: minimum,
  })
  const reason =
    hops === null
      ? 'outside'
      : hops === 0
        ? 'root'
        : qualifyingHops === null
          ? 'older'
          : paths.length < minimum
            ? 'shared'
            : 'meets-policy'
  return { id: subject, allowed: reason === 'meets-policy', reason, hops, qualifyingHops }
}

// Hold this object on the relying side. The proof never chooses the graph,
// root, required paths, cutoff or the time at which the decision is made.
export function connectionCheck(origin, settings) {
  const policy = connectionPolicy(settings)
  const proof = challenge(origin)
  return Object.freeze({
    request: proof.request,
    policy,
    async check(input, source) {
      const id = await proof.verify(input)
      const net = typeof source === 'function' ? await source() : source
      readRequest(proof.request)
      return evaluateConnection(net, id, policy)
    },
  })
}
