// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { matches, literal, id, signature } from './fields.js'
import { maxBundleBytes, maxBatch, parseJson, readBounded, utf, TransferLimit } from './codec.js'
import { canon, decode, encode, verifyBytes } from './events.js'
import { Network, wireOf } from './network.js'
import { currentDevice, canSign } from './devices.js'

const header = {
  format: literal('llap/1'),
  sender: id,
  tip: id,
  records: (v) => Number.isSafeInteger(v) && v > 0 && v <= maxBatch,
}
const format = (h) =>
  h?.format === 'llap/2' ? { ...header, format: literal('llap/2'), device: id, grant: id } : header
const shape = (h) => ({
  ...format(h),
  signature,
  events: (v) => Array.isArray(v) && v.length <= maxBatch,
})
const message = (h) => utf('llap.transfer.v' + h.format.at(-1) + '\n' + canon(h))

// This is a transport receipt. It grants no link, login or device authority.
export async function pack(net, me) {
  return buildTransfer(net, me)
}

// Encode only missing events, but apply the same limit to the full transfer.
export async function packMeeting(net, me, known) {
  const indices = new Map()
  for (const key of known) indices.set(key, indices.size)
  return buildTransfer(net, me, indices)
}

async function buildTransfer(net, me, indices) {
  if (!net.people.has(me.id) || !net.tip) throw Error('Create your own profile before sharing.')
  const h = {
    ...(me.device
      ? { format: 'llap/2', device: me.device, grant: me.grant }
      : { format: 'llap/1' }),
    sender: me.id,
    tip: net.tip,
    records: net.events.size,
  }
  if (!canSign(net, me)) throw Error('Only an active device can share updates.')
  if (!matches(h, format(h))) throw Error('Check the transfer size and profile.')
  const events = []
  let cost = 0
  for (const event of net.events.values()) {
    cost += recordBytes(event)
    events.push(indices?.get(event.id) ?? wireOf(event))
  }
  const key = await crypto.subtle.importKey('pkcs8', decode(me.signKey), 'Ed25519', false, ['sign'])
  const signature = encode(new Uint8Array(await crypto.subtle.sign('Ed25519', key, message(h))))
  const data = { ...h, events, signature }
  const bytes = utf(JSON.stringify({ ...h, events: [], signature })).length + cost - 1
  if (bytes > maxBundleBytes) throw Error('This network is too large for a single transfer.')
  return data
}

export async function unpack(raw) {
  return readTransfer(raw)
}

// Only a negotiated meeting has a private, immutable list of events that
// this screen advertised. Standalone transfers must always be self-contained.
export async function unpackMeeting(raw, advertised) {
  return readTransfer(raw, advertised)
}
async function readTransfer(raw, advertised) {
  const parsed = parseJson(raw, maxBundleBytes)
  if (!matches(parsed, shape(parsed))) throw Error('Choose a signed LLAP transfer file.')
  const { events, signature, ...h } = parsed
  if (events.length !== h.records) throw Error('Incomplete network transfer.')
  if (!(await verifyBytes(h.device ?? h.sender, signature, message(h))))
    throw Error('Could not verify the sender of this transfer.')
  const net = new Network()
  if (advertised) {
    // Bound the expanded form before replay. In particular an input full
    // of repeated references cannot multiply a large local record.
    const used = new Set()
    let bytes = utf(JSON.stringify({ ...h, events: [], signature })).length + events.length - 1
    for (let i = 0; i < events.length; i++) {
      const entry = events[i]
      if (typeof entry === 'number') {
        if (
          !Number.isSafeInteger(entry) ||
          entry < 0 ||
          entry >= advertised.length ||
          used.has(entry)
        )
          throw Error('Invalid meeting reference.')
        used.add(entry)
        bytes += recordBytes(advertised[entry]) - 1
      } else bytes += utf(JSON.stringify(entry)).length
      if (bytes > maxBundleBytes) throw Error('This network is too large for a single transfer.')
    }
  }
  for (const w of events) {
    if (advertised && typeof w === 'number') await net.replayRecord(advertised[w])
    else await net.replay(w)
  }
  if (!net.people.has(h.sender) || net.events.size !== events.length || net.tip !== h.tip)
    throw Error('These records do not match the signed transfer.')
  if (net.forks.has(h.sender) || (h.device && !currentDevice(net, h.sender, h.device, h.grant)))
    throw Error('This update came from an inactive device.')
  return { net, sender: h.sender, ...(h.device ? { device: h.device, grant: h.grant } : {}) }
}

// Count each record once however often its history is measured.
const sizes = new WeakMap()
function recordBytes(event) {
  let size = sizes.get(event)
  if (size === undefined) sizes.set(event, (size = utf(JSON.stringify(wireOf(event))).length + 1))
  return size
}
// What `pack` would write for this history, with room for its signed header.
export function transferBytes(net) {
  let total = 1024
  for (const event of net.events.values()) total += recordBytes(event)
  return total
}
const fits = (net) => net.events.size <= maxBatch && transferBytes(net) <= maxBundleBytes

// Build a preview so a caller can commit to durable local storage before
// replacing the active view. Always replay against this graph's own order.
// A copy that still fits in one transfer refuses an import that would end
// that, since its owner could then neither export it nor meet anyone. Pass
// `bounded: false` only for a view that is never packed, such as a relay's.
export async function merge(local, other, { bounded = true } = {}) {
  const next = local.copy()
  const records = []
  for (const e of other.events.values()) {
    if (next.events.has(e.id)) continue
    const event = await next.replayRecord(e)
    records.push(wireOf(event))
  }
  if (bounded && records.length && !fits(next) && fits(local))
    throw new TransferLimit(
      'This update would make your history too large to share or back up. Nothing was added.',
    )
  return { next, records }
}
export const transferPrefix = 'llap:transfer:1:'
export async function transferText(bundle) {
  const input = utf(JSON.stringify(bundle))
  const stream = new Blob([input]).stream().pipeThrough(new CompressionStream('gzip'))
  return transferPrefix + encode(await readBounded(stream, maxBundleBytes))
}
export async function readTransferText(value) {
  if (!value.startsWith(transferPrefix) || value.length > maxBundleBytes * 1.4)
    throw Error('Not a network transfer.')
  const stream = new Blob([decode(value.slice(transferPrefix.length))])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'))
  return unpack(await readBounded(stream, maxBundleBytes))
}
