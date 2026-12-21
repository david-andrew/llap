// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { createHash } from 'node:crypto'

// Bind the bytes used for later reads to the rows that passed replay or
// durable append. Never interpolate unchecked database text into a page.
const stamp = (data) => createHash('sha256').update(data).digest('base64url')
const prefix = Buffer.from('{"events":[')
const comma = Buffer.from(',')
const maxCacheBytes = 1024 * 1024
export class StoredHistoryError extends Error {
  constructor() {
    super('Could not read the verified history. Keep your local copy and contact the operator.')
  }
}

// Keep the route and recipient information used by the relay. The much
// larger sealed payload is needed only by a caller inspecting the full
// record. This separate closure never holds a reference to that record.
function mailBody(members, n, load) {
  return Object.freeze({
    type: 'mail',
    members,
    get box() {
      const { box } = JSON.parse(load(n)).body
      for (const entry of box.keys) Object.freeze(entry)
      Object.freeze(box.keys)
      return Object.freeze(box)
    },
  })
}

export function relayPages(db, net) {
  const stamps = []
  const page = db.prepare(
    'SELECT n,CAST(wire AS BLOB) AS data FROM log WHERE n>? AND n<=? ORDER BY n LIMIT 100',
  )
  const one = db.prepare('SELECT wire FROM log WHERE n=?')
  const cache = new Map()
  const groups = new Map()
  let retained = 0,
    hits = 0,
    misses = 0
  function load(n) {
    const data = one.get(n)?.wire
    if (typeof data !== 'string' || stamp(data) !== stamps[n - 1]) throw new StoredHistoryError()
    return data
  }
  function compact(event, n) {
    if (event.body.type !== 'mail') return
    const key = event.body.members.join('.')
    let members = groups.get(key)
    if (!members) {
      members = event.body.members
      if (groups.size >= 64) groups.delete(groups.keys().next().value)
      groups.set(key, members)
    }
    net.events.set(event.id, Object.freeze({ ...event, body: mailBody(members, n, load) }))
  }
  function evict(key) {
    retained -= cache.get(key).length
    cache.delete(key)
  }
  function read(after, limit = 256 * 1024) {
    const total = net.events.size
    const key = after + '/' + limit
    // Only complete non-terminal pages are cached. Neither a new append
    // nor another reader's current position can change their contents.
    if (cache.has(key)) {
      hits++
      return cache.get(key)
    }
    misses++
    let bytes = 0,
      next = after
    const chunks = [prefix]
    for (const { n, data } of page.iterate(after, total)) {
      // Always make progress even for a single record over the soft limit.
      if (next !== after && bytes + data.length > limit) break
      if (n !== next + 1 || stamp(data) !== stamps[next]) throw new StoredHistoryError()
      if (next !== after) chunks.push(comma)
      chunks.push(data)
      bytes += data.length
      next++
    }
    if (next === after && next < total) throw new StoredHistoryError()
    const info = JSON.stringify({
      next,
      more: next < total,
      previous: net.checkpoints[after - 1] ?? null,
      tip: net.checkpoints[next - 1] ?? null,
    })
    chunks.push(Buffer.from('],' + info.slice(1)))
    const data = Buffer.concat(chunks)
    if (next < total && data.length <= maxCacheBytes) {
      while (cache.size >= 8 || retained + data.length > maxCacheBytes)
        evict(cache.keys().next().value)
      retained += data.length
      cache.set(key, data)
    }
    return data
  }
  return {
    record: (wire) => stamps.push(stamp(wire)),
    compact,
    read,
    stats: () => ({ pageCacheBytes: retained, pageHits: hits, pageMisses: misses }),
  }
}
