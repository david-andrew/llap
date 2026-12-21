// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { canSign } from './devices.js'
import { sealEnvelope, unseal } from './envelope.js'
import { id, binary, signature, string, literal, matches } from './fields.js'
import { parseJson, utf } from './codec.js'
import { canon, hash, encode, decode } from './events.js'
import { signed, validate, label } from './statement.js'

const signalBytes = 64 * 1024
const sdpMax = 48 * 1024
const context = { purpose: 'live', v: 1 }
const stages = ['knock', 'offer', 'answer']
const signalShape = {
  ephemeral: id,
  salt: id,
  iv: binary(12),
  wrapped: binary(40),
  cipher: binary(17, signalBytes + 16),
}
export const freshNonce = () => encode(crypto.getRandomValues(new Uint8Array(32)))
export const slotOf = (me) => me.grant ?? me.id
export function endpoint(net, slot) {
  const primary = net.people.get(slot)
  if (primary && !net.forks.has(slot))
    return Object.freeze({ slot, owner: slot, key: slot, box: primary.box })
  const d = net.devices.get(slot)
  if (d?.state === 'active' && !net.forks.has(d.owner))
    return Object.freeze({ slot, owner: d.owner, key: d.key, box: d.box })
}
export function permitted(net, me, slot) {
  const peer = endpoint(net, slot)
  return (
    !!peer &&
    canSign(net, me) &&
    slotOf(me) !== slot &&
    (peer.owner === me.id || net.canMessage(me.id, peer.owner))
  )
}
export async function roomFor(slot) {
  if (!id(slot)) throw Error('Unknown room address.')
  const bits = Array.from(await hash('llap.room.v1\n' + slot), (b) =>
    b.toString(2).padStart(8, '0'),
  ).join('')
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let room = ''
  for (let i = 0; i < 60; i += 5) room += alphabet[parseInt(bits.slice(i, i + 5), 2)]
  return room
}

// Make the target slot implicit on the rendezvous wire. The recipient inserts
// it locally before authenticating the envelope.
export async function sealSignal(peer, statement, purpose = context) {
  const bytes = utf(canon(statement))
  if (bytes.length > signalBytes) throw Error('Connection description is too large.')
  const { keys, ...box } = await sealEnvelope(purpose, [[peer.slot, peer.box]], bytes)
  return encode(utf(canon({ ...box, wrapped: keys[0].wrapped })))
}
export async function openSignal(me, packet, purpose = context) {
  if (!string(124000, true)(packet)) throw Error('Invalid signal size.')
  const data = parseJson(decode(packet), 91000)
  if (!matches(data, signalShape)) throw Error('Incomplete connection signal.')
  const { wrapped, ...box } = data
  const bytes = await unseal(purpose, { ...box, keys: [{ slot: slotOf(me), wrapped }] }, me)
  return parseJson(bytes, signalBytes)
}

// Inbound side starts with a challenge. Outbound side already knows who it
// dialed. Bind each signed message to the entire preceding exchange.
export function handshake(net, me, target = null, challenge = null) {
  const guest = target !== null
  if (
    !canSign(net, me) ||
    (guest && (!id(challenge) || !permitted(net, me, target))) ||
    (!guest && challenge !== null)
  )
    throw Error('A current link or another active device is required.')
  const first = guest ? challenge : freshNonce()
  let second = guest ? freshNonce() : null,
    prior = null,
    step = 0,
    busy = false
  const deadline = Date.now() + 60000
  const check = () => {
    if (Date.now() >= deadline || !canSign(net, me) || (target && !permitted(net, me, target)))
      throw Error('This connection is no longer available.')
  }
  const next = async (write, input) => {
    check()
    if (busy || step >= stages.length || write !== (guest === (step % 2 === 0)))
      throw Error('Unexpected connection step.')
    busy = true
    try {
      const kind = stages[step]
      const fields = {
        v: literal(1),
        kind: literal(kind),
        from: id,
        to: id,
        first: literal(first),
        second: second ? literal(second) : id,
        prior: literal(prior),
        sdp: step ? string(sdpMax, true) : literal(''),
      }
      let packet, record
      if (write) {
        const data = { v: 1, kind, from: slotOf(me), to: target, first, second, prior, sdp: input }
        if (!matches(data, fields)) throw Error('Invalid connection description.')
        record = await signed('live', me, data)
        packet = await sealSignal(endpoint(net, target), record)
      } else {
        record = await openSignal(me, input)
        if (
          !matches(record, { ...fields, sig: signature }) ||
          record.to !== slotOf(me) ||
          (target && record.from !== target) ||
          !permitted(net, me, record.from)
        )
          throw Error('This connection does not match the current request.')
        await validate('live', endpoint(net, record.from).key, record)
      }
      const digest = encode(await hash(label('live.transcript', record)))
      check()
      if (!write) {
        if (!permitted(net, me, record.from)) throw Error('This profile is unavailable.')
        target = record.from
        second = record.second
      }
      prior = digest
      step++
      return write ? packet : record.sdp
    } finally {
      busy = false
    }
  }
  return Object.freeze({
    challenge: first,
    allowed: () => !!target && permitted(net, me, target),
    get peer() {
      return target ? endpoint(net, target) : undefined
    },
    get complete() {
      return step === stages.length
    },
    write: (sdp = '') => next(true, sdp),
    read: (packet) => next(false, packet),
  })
}
