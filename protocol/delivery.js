// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { canSign, currentDevice } from './devices.js'
import { id, envelope, matches, literal, sortedKeys, signature, isRecord } from './fields.js'
import { canon, encode, hash } from './events.js'
import { wireOf } from './network.js'
import { parseJson, utf, maxBundleBytes, maxBatch, readBounded } from './codec.js'
import { sharedHistory, ancestors, historyTips, validTips } from './changes.js'
import { pack, unpack } from './transfer.js'
import { sealEnvelope, unseal } from './envelope.js'
import { signed, validate } from './statement.js'
import { maxMembers, roster, recipientSlots } from './mail.js'

// An opaque file for a carrier chosen by the person. The recipient slot IDs
// and approximate size remain visible. No secrets, callbacks or code travel.
export const deliveryPrefix = 'llap:delivery:1:'
export const changesPrefix = 'llap:changes:1:'
const context = Object.freeze({ purpose: 'delivery', v: 1 })
const changeContext = Object.freeze({ purpose: 'changes', v: 1 })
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
  const box = await wrap(context, recipients, { receipt, transfer })
  if (tip !== net.tip || tip !== transfer.tip)
    throw Error('Your network changed. Prepare the update again.')
  return deliveryPrefix + canon(box)
}

async function wrap(purpose, recipients, body) {
  const bytes = utf(JSON.stringify(body))
  if (bytes.length > rawLimit) throw Error('The signed update is too large to send in a file.')
  const data = await transform(bytes, new CompressionStream('gzip'), compressedLimit)
  return sealEnvelope(purpose, recipients, data)
}
async function read(net, me, text, prefix, purpose) {
  if (typeof text !== 'string' || !text.startsWith(prefix) || text.length > maxDeliveryBytes)
    throw Error('Open a complete encrypted LLAP update.')
  const box = parseJson(text.slice(prefix.length), maxDeliveryBytes)
  if (!validBox(box) || !canSign(net, me) || !box.keys.some((k) => k.slot === (me.grant ?? me.id)))
    throw Error('This update isn’t addressed to this device. Ask for a fresh copy.')
  let compressed
  try {
    compressed = await unseal(purpose, box, me)
  } catch {
    throw Error('This update could not be opened on this device.')
  }
  const bytes = await transform(compressed, new DecompressionStream('gzip'), rawLimit)
  return { body: parseJson(bytes, rawLimit), box }
}
export async function openDelivery(net, me, text) {
  const { body, box } = await read(net, me, text, deliveryPrefix, context)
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

// A compact delivery is a signed list of changes, never a claim of complete
// history. No base record is installed on the strength of a receipt alone.
const delta = {
  v: literal(1),
  sender: id,
  slot: id,
  members: proof.members,
  targets: (v) => sortedKeys(v, 1, 63, (k) => k),
  base: validTips,
  digest: id,
  sig: signature,
}
const digest = async (ids) => encode(await hash('llap.changes.events.v1\n' + canon(ids)))
const full = () => Error('This device needs an earlier update. Ask for the full encrypted file.')

function plan(net, me, members, hints) {
  const audience = roster(members)
  allowed(net, me, audience)
  const recipients = keys(net, audience, me.id)
  const shared = sharedHistory(net, recipients.keys(), hints)
  if (!shared || (me.grant && !shared.omitted.has(me.grant))) return null
  const count = net.events.size - shared.omitted.size
  if (!count || count > maxBatch) return null
  return { audience, recipients, count, ...shared }
}

export function changesSize(net, me, members, hints) {
  const result = plan(net, me, members, hints)
  if (result) return { count: result.count, omitted: result.omitted.size }
  return null
}

export async function prepareChanges(net, me, members, hints) {
  const tip = net.tip
  const result = plan(net, me, members, hints)
  if (!result) throw Error('Use the full encrypted update for these devices.')
  const { audience, recipients, base, omitted } = result
  const events = [],
    ids = []
  for (const [key, event] of net.events)
    if (!omitted.has(key)) {
      events.push(wireOf(event))
      ids.push(key)
    }
  const receipt = await signed('changes', me, {
    v: 1,
    sender: me.id,
    slot: me.grant ?? me.id,
    members: audience,
    targets: [...recipients.keys()].sort(),
    base,
    digest: await digest(ids),
  })
  const box = await wrap(changeContext, recipients, { receipt, events })
  if (tip !== net.tip) throw Error('Your network changed. Prepare the update again.')
  return changesPrefix + canon(box)
}

function checkAudience(net, me, r) {
  allowed(net, me, r.members)
  const slots = keys(net, r.members, r.sender)
  if (slots.size !== r.targets.length || r.targets.some((slot) => !slots.has(slot))) throw full()
  if (r.slot === r.sender) return r.sender
  const signer = net.devices.get(r.slot)
  if (!signer || !currentDevice(net, r.sender, signer.key, r.slot)) throw full()
  return signer.key
}

export async function openChanges(net, me, text) {
  const tip = net.tip
  const { body, box } = await read(net, me, text, changesPrefix, changeContext)
  if (
    !matches(body, {
      receipt: (v) => matches(v, delta),
      events: (v) => Array.isArray(v) && v.length > 0 && v.length <= maxBatch,
    })
  )
    throw Error('Incomplete changes.')
  const { receipt: r, events } = body
  if (
    r.sender === me.id ||
    !r.members.includes(r.sender) ||
    box.keys.length !== r.targets.length ||
    box.keys.some((k, i) => k.slot !== r.targets[i])
  )
    throw Error('The conversation and its recipients disagree.')
  const key = checkAudience(net, me, r)
  await validate('changes', key, r)
  const claimed = ancestors(net, r.base)
  if (!claimed) throw full()
  const next = net.copy()
  const ids = [],
    received = []
  for (const wire of events) {
    const size = next.events.size
    const e = await next.replay(wire)
    if (claimed.has(e.id)) throw Error('Repeated record in the update.')
    ids.push(e.id)
    claimed.add(e.id)
    if (next.events.size > size) received.push(e.id)
  }
  if ((await digest(ids)) !== r.digest) throw Error('The signed list of changes does not match.')
  if (checkAudience(next, me, r) !== key || tip !== net.tip)
    throw Error('The devices changed. Open a fresh update.')
  return {
    next,
    sender: r.sender,
    slot: r.slot,
    members: r.members,
    received,
    tips: historyTips(next, claimed),
  }
}
