// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { canSign, currentDevice } from './devices.js'
import { inspectDevice, checkDelivery } from './pairing.js'
import { sealEnvelope, unseal } from './envelope.js'
import { id, binary, signature, string, literal, matches } from './fields.js'
import { parseJson, utf } from './codec.js'
import { canon, hash, encode, decode, identity } from './events.js'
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
  return signals(me, guest ? endpoint(net, target) : null, challenge, {
    valid: (peer) => canSign(net, me) && (!peer || permitted(net, me, peer.slot)),
    resolve: (record) => endpoint(net, record.from),
  })
}

// A pending device cannot join live sharing. It hosts a return address
// solely for its own signed enrollment approval. The original device has
// to have issued that grant and approved exactly those keys beforehand.
export async function approvalReceiver(pending) {
  const { request, hash } = await inspectDevice(pending.code)
  const me = pending.me
  const valid = () =>
    !pending.consumed &&
    !me.device &&
    !me.grant &&
    me.id === request.key &&
    me.box === request.box &&
    Date.now() < request.until
  if (!valid()) throw Error('Start a new device request.')
  return Object.freeze({
    hash,
    until: request.until,
    valid,
    start: () =>
      signals(me, null, null, {
        request: hash,
        valid,
        resolve: (record) =>
          record.from !== me.id &&
          Object.freeze({ slot: record.from, key: record.from, box: record.box }),
      }),
  })
}

export async function approvalSender(net, me, to, code, file) {
  const { request, hash } = await checkDelivery(net, me, to, code, file)
  const target = Object.freeze({ slot: request.key, key: request.key, box: request.box })
  const valid = () =>
    !me.device &&
    !me.grant &&
    canSign(net, me) &&
    currentDevice(net, me.id, request.key, to) &&
    net.devices.get(to).box === request.box &&
    Date.now() < request.until
  if (!valid()) throw Error('That approval is no longer available.')
  return Object.freeze({
    hash,
    until: request.until,
    valid,
    start: (challenge) =>
      signals(me, target, challenge, { request: hash, valid, resolve: () => target }),
  })
}

// An opt-in troubleshooting address identifies only a temporary receiver.
// No profile, device grant, network, or user-provided signing key is involved.
const observationWindow = 60 * 60_000
export async function diagnosticViewer() {
  const me = await identity()
  const address = Object.freeze({
    v: 1,
    key: me.id,
    box: me.box,
    until: Date.now() + observationWindow,
  })
  return diagnosticRoute(me, address, false)
}
export async function diagnosticSource(input) {
  if (!matches(input, { v: literal(1), key: id, box: id, until: Number.isSafeInteger }))
    throw Error('Use a troubleshooting address from the other screen.')
  const address = Object.freeze({ ...input })
  return diagnosticRoute(await identity(), address, true)
}
async function diagnosticRoute(me, address, sending) {
  const hashId = encode(await hash(label('diagnostic.address', address)))
  const remaining = address.until - Date.now()
  if (remaining <= 0 || remaining > observationWindow + 60_000)
    throw Error('This troubleshooting address expired or the clocks differ.')
  const stop = performance.now() + Math.min(remaining, observationWindow)
  const valid = () => Date.now() < address.until && performance.now() < stop
  const target = Object.freeze({ slot: address.key, key: address.key, box: address.box })
  return Object.freeze({
    address,
    sending,
    valid,
    hash: hashId,
    start: (challenge) =>
      signals(me, sending ? target : null, sending ? challenge : null, {
        diagnostic: true,
        request: hashId,
        valid,
        resolve: (record) =>
          record.from !== me.id &&
          Object.freeze({ slot: record.from, key: record.from, box: record.box }),
      }),
  })
}

// Only ordinary live channels resolve an endpoint through an existing graph.
// Data-only channels bind the specific request and both public keys instead.
function signals(me, peer, challenge, { request, valid, resolve, diagnostic = false }) {
  const guest = !!peer
  const purpose = request
    ? { purpose: diagnostic ? 'diagnostic' : 'device-return', v: 1, request }
    : context
  const domain = diagnostic ? 'diagnostic' : request ? 'device.return' : 'live'
  if (!valid(peer) || (guest ? !id(challenge) : challenge !== null))
    throw Error('Invalid connection request.')
  const first = guest ? challenge : freshNonce()
  let second = guest ? freshNonce() : null,
    prior = null,
    step = 0,
    busy = false
  const deadline = Date.now() + 60000
  const check = () => {
    if (Date.now() >= deadline || !valid(peer))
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
        ...(request ? { request: literal(request), box: id } : {}),
        first: literal(first),
        second: second ? literal(second) : id,
        prior: literal(prior),
        sdp: step ? string(sdpMax, true) : literal(''),
      }
      let packet,
        record,
        remote = peer
      if (write) {
        const data = {
          v: 1,
          kind,
          from: slotOf(me),
          to: peer.slot,
          first,
          second,
          prior,
          sdp: input,
          ...(request ? { request, box: me.box } : {}),
        }
        if (!matches(data, fields)) throw Error('Invalid connection description.')
        record = await signed(domain, me, data)
        packet = await sealSignal(peer, record, purpose)
      } else {
        record = await openSignal(me, input, purpose)
        if (!matches(record, { ...fields, sig: signature }) || record.to !== slotOf(me))
          throw Error('This connection does not match the current request.')
        remote = peer ?? resolve(record)
        if (
          !remote ||
          record.from !== remote.slot ||
          (request && record.box !== remote.box) ||
          !valid(remote)
        )
          throw Error('This connection does not match the current request.')
        await validate(domain, remote.key, record)
      }
      const digest = encode(await hash(label(domain + '.transcript', record)))
      check()
      if (!write) {
        if (!valid(remote)) throw Error('This profile is unavailable.')
        peer = remote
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
    ...(request
      ? { dataOnly: true, channelLabel: diagnostic ? 'llap-diagnostic/1' : 'llap-device/1' }
      : {}),
    allowed: () => !!peer && valid(peer) && Date.now() < deadline,
    get peer() {
      return peer ?? undefined
    },
    get complete() {
      return step === stages.length
    },
    write: (sdp = '') => next(true, sdp),
    read: (packet) => next(false, packet),
  })
}
