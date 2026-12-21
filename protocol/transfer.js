// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { matches, literal, id, signature } from './fields.js'
import { maxBundleBytes, maxBatch, parseJson, readBounded, utf } from './codec.js'
import { canon, decode, encode } from './events.js'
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
  const events = Array.from(net.events.values(), wireOf)
  const key = await crypto.subtle.importKey('pkcs8', decode(me.signKey), 'Ed25519', false, ['sign'])
  const signature = encode(new Uint8Array(await crypto.subtle.sign('Ed25519', key, message(h))))
  const data = { ...h, events, signature }
  if (utf(JSON.stringify(data)).length > maxBundleBytes)
    throw Error('This network is too large for a single transfer.')
  return data
}

export async function unpack(raw) {
  const parsed = parseJson(raw, maxBundleBytes)
  if (!matches(parsed, shape(parsed))) throw Error('Choose a signed LLAP transfer file.')
  const { events, signature, ...h } = parsed
  if (events.length !== h.records) throw Error('Incomplete network transfer.')
  const key = await crypto.subtle.importKey('raw', decode(h.device ?? h.sender), 'Ed25519', false, [
    'verify',
  ])
  if (!(await crypto.subtle.verify('Ed25519', key, decode(signature), message(h))))
    throw Error('Could not verify the sender of this transfer.')
  const net = new Network()
  for (const w of events) await net.replay(w)
  if (!net.people.has(h.sender) || net.events.size !== events.length || net.tip !== h.tip)
    throw Error('These records do not match the signed transfer.')
  if (net.forks.has(h.sender) || (h.device && !currentDevice(net, h.sender, h.device, h.grant)))
    throw Error('This update came from an inactive device.')
  return { net, sender: h.sender, ...(h.device ? { device: h.device, grant: h.grant } : {}) }
}

// Build a preview so a caller can commit to durable local storage before
// replacing the active view. Input undergoes fresh signature verification.
export async function merge(local, other) {
  const next = local.copy()
  const records = []
  for (const e of other.events.values()) {
    if (next.events.has(e.id)) continue
    const wire = wireOf(e)
    await next.replay(wire)
    records.push(wire)
  }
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
