// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { sortedKeys } from './fields.js'

// A hint names records that an individual device previously sent us.
// Following prev covers signed predecessors, never unrelated dependencies.
export const maxTips = 128
export const validTips = (tips) => sortedKeys(tips, 1, maxTips, (x) => x)

export function historyTips(net, ids = net.events.keys()) {
  const selected = Array.from(ids)
  const heads = new Set(selected)
  for (const id of selected) {
    const e = net.events.get(id)
    if (!e) throw Error('Unknown signed record.')
    heads.delete(e.prev)
  }
  // If the graph is large, leave more records in the next delivery.
  return [...heads].slice(-maxTips).sort()
}

export function ancestors(net, tips) {
  if (!validTips(tips)) return null
  const result = new Set()
  for (const key of tips) {
    let id = key
    while (id && !result.has(id)) {
      const event = net.events.get(id)
      if (!event) return null
      result.add(id)
      id = event.prev
    }
  }
  return result
}

// Intersect verified ancestry for every recipient slot. Losing a hint can
// increase a file's size, never add authority or skip a required check.
export function sharedHistory(net, slots, hints) {
  let common = null
  for (const slot of slots) {
    const known = ancestors(net, hints.get(slot))
    if (!known) return null
    if (!common) common = known
    else for (const id of common) if (!known.has(id)) common.delete(id)
    if (!common.size) return null
  }
  if (!common) return null
  const base = historyTips(net, common)
  const omitted = ancestors(net, base)
  return { base, omitted }
}
