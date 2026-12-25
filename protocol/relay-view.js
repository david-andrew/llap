// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// A browser may have seen the same signed records as a newly selected
// relay in a different order. Preserve both orders and never use one
// replica's checkpoint to resume another.
import { Network, sync, wireOf } from './network.js'
import { merge } from './transfer.js'
import { maxBatch, maxSeriesBytes, maxSeriesRecords, utf } from './codec.js'
import { matches, id, literal } from './fields.js'

const changed = () => {
  throw Error('Network changed during the check. Try again.')
}
const missing = () => {
  throw Error('The relay is missing some of your signed history. Nothing was uploaded or changed.')
}
const invalid = () => {
  throw Error('This relay position does not match your saved history. Keep the local copy.')
}
function ordering(local, remote) {
  const positions = new Map()
  for (const key of local.events.keys()) positions.set(key, positions.size)
  const order = Array.from(remote.events.keys(), (key) => positions.get(key))
  // Every subsequent successful sync appends the same suffix on both sides.
  while (order.length && order.at(-1) === order.length - 1) order.pop()
  return Object.freeze(order)
}
function permutation(values, limit) {
  return (
    Array.isArray(values) &&
    values.length >= 2 &&
    values.length <= limit &&
    new Set(values).size === values.length &&
    Array.from(values).every((i) => Number.isSafeInteger(i) && i >= 0 && i < values.length)
  )
}
// Transport only. Each event keeps its own signature and wire format.
export function seriesRequest(tip, events) {
  if (
    !id(tip) ||
    !Array.isArray(events) ||
    events.length < 2 ||
    events.length > maxSeriesRecords ||
    utf(JSON.stringify({ tip, events })).length > maxSeriesBytes
  )
    throw Error('This change is too large to save together. Choose fewer items or a smaller photo.')
  return { tip, events }
}

export class RelayView {
  #base
  #cache
  #options
  series = false
  constructor(base, { request } = {}) {
    if (typeof base !== 'string') throw Error('Choose a relay address.')
    this.#base = base
    this.#options = {
      request: async (url, init) => {
        const response = await (request ?? fetch)(url, init)
        if (response.ok) this.series = response.headers?.get('LLAP-Series') === '1'
        return response
      },
    }
  }
  async #stage(local, remote, order) {
    const before = local.tip
    const { next } = await merge(local, remote, { bounded: false })
    if (before !== local.tip) changed()
    if (next.events.size !== remote.events.size) missing()
    const tip = remote.tip
    if (tip === next.tip) return { next, tip, position: null }
    const position = Object.freeze({
      source: this.#base,
      local: next.tip,
      tip,
      order: order ?? ordering(next, remote),
    })
    this.#cache = { position, remote }
    return { next, tip, position }
  }
  // Explicit first visit only. Never call this automatically on refresh failure.
  async join(local) {
    const before = local.tip
    const remote = new Network()
    await sync(remote, this.#base, 0, undefined, this.#options)
    if (local.tip !== before) changed()
    if (local.events.size > remote.events.size) missing()
    for (const key of local.events.keys()) if (!remote.events.has(key)) missing()
    return this.#stage(local, remote)
  }
  async #restore(local, position) {
    const n = local.events.size
    if (
      n > maxBatch ||
      !matches(position, {
        source: literal(this.#base),
        local: literal(local.tip),
        tip: id,
        order: (values) => permutation(values, n),
      })
    )
      invalid()
    if (this.#cache) {
      const { position: known, remote } = this.#cache
      if (
        known.local === position.local &&
        known.tip === position.tip &&
        known.order.length === position.order.length &&
        known.order.every((x, i) => x === position.order[i])
      )
        return remote.copy()
    }
    const events = [...local.events.values()]
    const remote = new Network()
    for (let i = 0; i < n; i++) await remote.replay(wireOf(events[position.order[i] ?? i]))
    if (remote.tip !== position.tip || remote.events.size !== n) invalid()
    return remote
  }
  // Pass the position stored atomically with local. A null position means
  // the replica and relay have always had identical ordered prefixes.
  async refresh(local, position = null) {
    const before = local.tip
    if (position === null) {
      const next = local.copy()
      await sync(next, this.#base, next.events.size, undefined, this.#options)
      if (local.tip !== before) changed()
      return { next, tip: next.tip, position: null }
    }
    const remote = await this.#restore(local, position)
    await sync(remote, this.#base, remote.events.size, undefined, this.#options)
    if (local.tip !== before) changed()
    if (remote.events.size > maxBatch) throw Error('The relay has too many records for this view.')
    return this.#stage(local, remote, Object.freeze([...position.order]))
  }
}
