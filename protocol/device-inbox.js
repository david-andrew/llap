// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Optional asynchronous exchange. Private sync is only for ONE profile. The
// carrier stores only the newest sealed update in each direction. It cannot
// say which records to apply or acknowledge a copy it hasn't opened.
import { freshNonce, endpoint, slotOf } from './live.js'
import { openMail } from './mail.js'
import { canSign } from './devices.js'
import { ancestors, historyTips, validTips } from './changes.js'
import { decode, encode, utf } from './events.js'
import { sealEnvelope, unseal } from './envelope.js'
import { label, signed, validate } from './statement.js'
import { maxBatch, maxBundleBytes, parseJson, readBounded, TransferLimit } from './codec.js'
import { matches, string, id } from './fields.js'
import { wireOf } from './network.js'

const headerBytes = 32 + 32 + 12 + 40
const proofBytes = 32 + 64
const compressedLimit = 25 * 1024 * 1024
export const maxInboxBytes = headerBytes + proofBytes + compressedLimit + 16
export class MissingBase extends Error {}
const digest = async (data) => encode(new Uint8Array(await crypto.subtle.digest('SHA-256', data)))
const invalid = () => Error('Choose an active device on this profile.')
const context = (owner, from, to) => ({ v: 1, purpose: 'device-inbox', owner, from, to })

function peer(net, me, slot) {
  const other = endpoint(net, slot)
  if (!canSign(net, me) || slot === slotOf(me) || other?.owner !== me.id) throw invalid()
  return other
}

// A carrier-specific, directional bearer capability. Never use this as an
// encryption key. Avoid putting it in URLs, request logs or exported state.
export async function inboxAddresses(net, me, slot, service) {
  const other = peer(net, me, slot)
  const pair = await addresses(me, other, service)
  peer(net, me, slot)
  return pair
}
async function addresses(me, other, service, mail = false) {
  const name = mail ? 'mail.inbox' : 'device.inbox'
  const { slot } = other
  if (!string(512, true)(service)) throw Error('Choose a device inbox service.')
  const secret = await crypto.subtle.importKey('pkcs8', decode(me.boxKey), 'X25519', false, [
    'deriveBits',
  ])
  const key = await crypto.subtle.importKey('raw', decode(other.box), 'X25519', false, [])
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: key }, secret, 256)
  const raw = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits'])
  const address = async (from, to) => {
    const bits = await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: utf('llap.' + name + '.v1'),
        info: utf(
          label(
            name + '.address',
            mail ? { from, to, service } : { owner: me.id, from, to, service },
          ),
        ),
      },
      raw,
      256,
    )
    return encode(new Uint8Array(bits))
  }
  const outbound = await address(slotOf(me), slot)
  const inbound = await address(slot, slotOf(me))
  return { outbound, inbound }
}

function join(...parts) {
  const data = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let start = 0
  for (const part of parts) {
    data.set(part, start)
    start += part.length
  }
  return data
}

// The recipient slot is implicit, exactly as in live signaling. Keep both
// the signature and a new random receipt inside the encrypted envelope.
async function seal(me, target, body, mail = false) {
  const raw = utf(JSON.stringify(body))
  if (raw.length > maxBundleBytes)
    throw new TransferLimit('This update is too large for automatic sync.')
  const compressed = await readBounded(
    new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip')),
    compressedLimit,
  )
  const header = mail
    ? mailContext(slotOf(me), target.slot)
    : context(me.id, slotOf(me), target.slot)
  const receipt = freshNonce()
  const { sig } = await signed(mail ? 'mail.inbox' : 'device.inbox', me, {
    ...header,
    receipt,
    digest: await digest(compressed),
  })
  const sealed = await sealEnvelope(
    header,
    [[target.slot, target.box]],
    join(decode(receipt), decode(sig), compressed),
  )
  const data = join(
    decode(sealed.ephemeral),
    decode(sealed.salt),
    decode(sealed.iv),
    decode(sealed.keys[0].wrapped),
    decode(sealed.cipher),
  )
  return { data, receipt }
}

// Omit only the signed predecessors of records the other device saved.
// Every replacement includes ALL remaining changes even after an outage.
export async function prepareInbox(net, me, slot, applicationData, confirmed = null) {
  const target = peer(net, me, slot)
  const tip = net.tip
  const omitted = ancestors(net, confirmed)
  const events = []
  for (const [id, event] of net.events) if (!omitted?.has(id)) events.push(wireOf(event))
  if (events.length > maxBatch || !string(maxBundleBytes)(applicationData))
    throw new TransferLimit('This update is too large for automatic sync.')
  const packet = await seal(me, target, { base: omitted ? confirmed : [], events, applicationData })
  peer(net, me, slot)
  if (tip !== net.tip) throw Error('Your network changed. Prepare the update again.')
  return { ...packet, tips: historyTips(net), count: events.length }
}

// The only packet allowed to a retired slot. Replace any waiting upload
// without sending the lost device any further history or preferences.
export async function retireInbox(net, me, slot, service) {
  const device = net.devices.get(slot)
  if (me.grant || !canSign(net, me) || device?.owner !== me.id || device.state !== 'revoked')
    throw invalid()
  const target = { slot, box: device.box }
  const { outbound } = await addresses(me, target, service)
  const { data } = await seal(me, target, { retire: slot })
  if (!canSign(net, me) || net.devices.get(slot)?.state !== 'revoked') throw invalid()
  return { outbound, data }
}

async function open(me, sender, data, mail = false) {
  if (
    !(data instanceof Uint8Array) ||
    data.length <= headerBytes + proofBytes + 16 ||
    data.length > maxInboxBytes
  )
    throw Error('Invalid device update size.')
  const header = mail
    ? mailContext(sender.slot, slotOf(me))
    : context(me.id, sender.slot, slotOf(me))
  const sealed = {
    ephemeral: encode(data.subarray(0, 32)),
    salt: encode(data.subarray(32, 64)),
    iv: encode(data.subarray(64, 76)),
    keys: [{ slot: header.to, wrapped: encode(data.subarray(76, headerBytes)) }],
    cipher: encode(data.subarray(headerBytes)),
  }
  const plain = await unseal(header, sealed, me)
  const receipt = encode(plain.subarray(0, 32))
  const sig = encode(plain.subarray(32, proofBytes))
  const compressed = plain.subarray(proofBytes)
  await validate(mail ? 'mail.inbox' : 'device.inbox', sender.key, {
    ...header,
    receipt,
    digest: await digest(compressed),
    sig,
  })
  const raw = await readBounded(
    new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip')),
    maxBundleBytes,
  )
  return { body: parseJson(raw, maxBundleBytes), receipt }
}

export async function receiveInbox(net, me, slot, data) {
  const sender = peer(net, me, slot)
  const tip = net.tip
  const { body, receipt } = await open(me, sender, data)
  // A primary can order the local app to stop. This is never a substitute
  // for the public revocation record in anyone's signed graph.
  if (me.grant && slot === me.id && matches(body, { retire: (v) => v === me.grant })) {
    if (tip !== net.tip || peer(net, me, slot).key !== sender.key) throw invalid()
    return { retire: true }
  }
  if (
    !matches(body, {
      base: (v) => Array.isArray(v) && (!v.length || validTips(v)),
      events: (v) => Array.isArray(v) && v.length <= maxBatch,
      applicationData: string(maxBundleBytes),
    })
  )
    throw Error('Incomplete device update.')
  const { next, received, claimed } = await replay(net, body)
  if (tip !== net.tip || peer(next, me, slot).key !== sender.key) throw invalid()
  // A concurrent local change must not be treated as a record the sender saw.
  return { next, received, claimed, applicationData: body.applicationData, receipt }
}

async function replay(net, body) {
  const claimed = body.base.length ? ancestors(net, body.base) : new Set()
  if (!claimed) throw new MissingBase('This device needs a full update.')
  const next = net.copy()
  const received = []
  let last
  for (const wire of body.events) {
    const size = next.events.size
    const event = await next.replay(wire)
    if (claimed.has(event.id)) throw Error('Repeated record in a device update.')
    last = event.id
    claimed.add(event.id)
    if (next.events.size > size) received.push(event.id)
  }
  return { next, received, claimed, last }
}

// Conversation delivery never has private sync fields, keys or control
// messages. Pin the actual sending and receiving slots in both directions.
const mailContext = (from, to) => ({ v: 1, purpose: 'mail-inbox', from, to })
function contact(net, me, slot) {
  const other = endpoint(net, slot)
  if (!other || !canSign(net, me) || !net.canMessage(me.id, other.owner))
    throw Error('A current message path is required.')
  return other
}
export async function mailInboxAddresses(net, me, slot, service) {
  const other = contact(net, me, slot)
  const pair = await addresses(me, other, service, true)
  contact(net, me, slot)
  return pair
}

function addressed(net, key, from, to) {
  const event = net.events.get(key)
  if (
    event?.body.type !== 'mail' ||
    event.author !== from.owner ||
    (event.grant ?? event.author) !== from.slot ||
    !event.body.members.includes(to.owner) ||
    !event.body.box.keys.some((k) => k.slot === to.slot) ||
    net.archived.has(key) ||
    net.withdrawn.has(key) ||
    !net.canConverse(event.body.members)
  )
    throw Error('Check the message and receiving devices.')
  return event
}
export function mailTarget(net, me, slot, key) {
  const other = contact(net, me, slot)
  addressed(net, key, endpoint(net, slotOf(me)), other)
  return other
}

// Carry the signed prefix ending at this send, never posts added later.
// A replacement includes every earlier message until pickup is confirmed.
export async function prepareMailInbox(net, me, slot, key, confirmed = null) {
  const other = mailTarget(net, me, slot, key)
  const tip = net.tip
  const known = ancestors(net, confirmed)
  const omitted = known && !known.has(key) ? known : null
  const events = []
  const ids = new Set()
  for (const [id, event] of net.events) {
    ids.add(id)
    if (!omitted?.has(id)) events.push(wireOf(event))
    if (id === key) break
  }
  if (events.length > maxBatch)
    throw new TransferLimit('This update is too large for message delivery.')
  const packet = await seal(
    me,
    other,
    { base: omitted ? confirmed : [], events, message: key },
    true,
  )
  mailTarget(net, me, slot, key)
  if (net.tip !== tip) throw Error('Prepare the message again.')
  return { ...packet, tips: historyTips(net, ids), count: events.length }
}

export async function receiveMailInbox(net, me, slot, data) {
  const other = contact(net, me, slot)
  const tip = net.tip
  const { body, receipt } = await open(me, other, data, true)
  if (
    !matches(body, {
      base: (v) => Array.isArray(v) && (!v.length || validTips(v)),
      events: (v) => Array.isArray(v) && v.length > 0 && v.length <= maxBatch,
      message: id,
    })
  )
    throw Error('Incomplete conversation delivery.')
  const { next, received, claimed, last } = await replay(net, body)
  const sender = contact(next, me, slot)
  const message = addressed(next, body.message, sender, endpoint(next, slotOf(me)))
  if (sender.key !== other.key || last !== message.id)
    throw Error('Unexpected message in the update.')
  await openMail(next, me, message)
  if (tip !== net.tip) throw Error('Check for messages again.')
  return { next, received, receipt, message: message.id, tips: historyTips(next, claimed) }
}
