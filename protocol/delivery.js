// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { canSign, currentDevice } from './devices.js'
import { id, envelope, matches, literal, sortedKeys, signature, isRecord } from './fields.js'
import { canon } from './events.js'
import { parseJson, utf, maxBundleBytes, readBounded } from './codec.js'
import { pack, unpack } from './transfer.js'
import { sealEnvelope, unseal } from './envelope.js'
import { signed, validate } from './statement.js'
import { maxMembers, roster, recipientSlots } from './mail.js'

// An opaque file for a carrier chosen by the person. The recipient slot IDs
// and approximate size remain visible. No secrets, callbacks or code travel.
export const deliveryPrefix = 'llap:delivery:1:'
const context = Object.freeze({ purpose: 'delivery', v: 1 })
const rawLimit = maxBundleBytes + 4096,
  compressedLimit = 25 * 1024 * 1024
export const maxDeliveryBytes = 35 * 1024 * 1024
const validBox = envelope(compressedLimit, 63)
const proof = {
  v: literal(1),
  sender: id,
  slot: id,
  tip: id,
  members: (v) => sortedKeys(v, 2, maxMembers, (k) => k),
  sig: signature,
}
const transform = (bytes, stream, limit) =>
  readBounded(new Blob([bytes]).stream().pipeThrough(stream), limit)
const keys = (net, members, sender) =>
  recipientSlots(
    net,
    members.filter((k) => k !== sender),
  )
function allowed(net, me, members) {
  if (!canSign(net, me) || !members.includes(me.id) || !net.canConverse(members))
    throw Error('Everyone needs current paths to each other. Check your network updates.')
}
export async function prepareDelivery(net, me, members) {
  const audience = roster(members)
  allowed(net, me, audience)
  const tip = net.tip
  const recipients = keys(net, audience, me.id)
  const transfer = await pack(net, me)
  const receipt = await signed('delivery', me, {
    v: 1,
    sender: me.id,
    slot: me.grant ?? me.id,
    tip,
    members: audience,
  })
  const bytes = utf(JSON.stringify({ receipt, transfer }))
  if (bytes.length > rawLimit) throw Error('The signed update is too large to send in a file.')
  const data = await transform(bytes, new CompressionStream('gzip'), compressedLimit)
  const box = await sealEnvelope(context, recipients, data)
  if (tip !== net.tip || tip !== transfer.tip)
    throw Error('Your network changed. Prepare the update again.')
  return deliveryPrefix + canon(box)
}

export async function openDelivery(net, me, text) {
  if (
    typeof text !== 'string' ||
    !text.startsWith(deliveryPrefix) ||
    text.length > maxDeliveryBytes
  )
    throw Error('Open a complete encrypted LLAP update.')
  const box = parseJson(text.slice(deliveryPrefix.length), maxDeliveryBytes)
  if (!validBox(box) || !canSign(net, me) || !box.keys.some((k) => k.slot === (me.grant ?? me.id)))
    throw Error('This update isn’t addressed to this device. Ask for a fresh copy.')
  let compressed
  try {
    compressed = await unseal(context, box, me)
  } catch {
    throw Error('This update could not be opened on this device.')
  }
  const bytes = await transform(compressed, new DecompressionStream('gzip'), rawLimit)
  const body = parseJson(bytes, rawLimit)
  if (!matches(body, { transfer: isRecord, receipt: (v) => matches(v, proof) }))
    throw Error('Incomplete delivery.')
  const { receipt: r, transfer } = body
  if (
    !r.members.includes(r.sender) ||
    r.sender === me.id ||
    r.tip !== transfer.tip ||
    r.sender !== transfer.sender ||
    r.slot !== (transfer.grant ?? transfer.sender)
  )
    throw Error('The delivery and its signed history disagree.')
  allowed(net, me, r.members)
  const remote = await unpack(JSON.stringify(transfer))
  await validate('delivery', remote.device ?? r.sender, r)
  allowed(remote.net, me, r.members)
  if (
    remote.device &&
    net.devices.has(r.slot) &&
    !currentDevice(net, r.sender, remote.device, r.slot)
  )
    throw Error('This delivery came from an inactive device.')
  const recipients = keys(remote.net, r.members, r.sender)
  if (recipients.size !== box.keys.length || box.keys.some((k) => !recipients.has(k.slot)))
    throw Error('The delivery and its recipients disagree.')
  return { ...remote, members: r.members }
}
