// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Call controls live only inside an authenticated data channel. A channel
// authenticates its endpoint, never a claimed third party.
import { id, sortedKeys, matches, literal } from './fields.js'
import { maxMembers } from './mail.js'
import { canSign } from './devices.js'
import { endpoint, permitted, freshNonce, slotOf } from './live.js'
import { canon, hash, encode } from './events.js'
const bool = (value) => typeof value === 'boolean'
const base = { v: literal(1), id }
const invitation = {
  ...base,
  kind: literal('invite'),
  host: id,
  slots: (v) => sortedKeys(v, 2, maxMembers, (x) => x),
  nonce: id,
  video: bool,
}
const status = { ...base, kind: (k) => k === 'join' || k === 'state', mic: bool, video: bool }
const leaving = { ...base, kind: (k) => k === 'leave' || k === 'decline' }
const callId = async ({ host, slots, nonce, video }) =>
  encode(await hash('llap.call.v1\n' + canon({ host, slots, nonce, video })))
export function readControl(input) {
  const data = structuredClone(input)
  if (!matches(data, status) && !matches(data, leaving) && !matches(data, invitation))
    throw Error('Unknown call control.')
  if (data.slots) Object.freeze(data.slots)
  return Object.freeze(data)
}
export function participants(net, me, slots) {
  if (!canSign(net, me) || !invitation.slots(slots) || !slots.includes(slotOf(me))) return
  const roster = slots.map((slot) => endpoint(net, slot)?.owner)
  if (roster.includes(undefined) || !net.canConverse(roster)) return
  return roster
}
export async function invite(net, me, slots, video) {
  if (!Array.isArray(slots)) throw Error('Choose your group first.')
  const text = {
    v: 1,
    kind: 'invite',
    host: slotOf(me),
    slots: [...slots].sort(),
    nonce: freshNonce(),
    video,
  }
  const data = readControl({ ...text, id: await callId(text) })
  if (!participants(net, me, data.slots))
    throw Error('Everyone needs an active device and a path to everyone else.')
  return data
}
export async function readInvitation(net, me, source, input) {
  const data = readControl(input)
  if (
    data.kind !== 'invite' ||
    source !== data.host ||
    !data.slots.includes(source) ||
    data.id !== (await callId(data)) ||
    !permitted(net, me, source) ||
    !participants(net, me, data.slots)
  )
    throw Error('The invitation does not match this conversation.')
  return data
}
export function allowedControl(net, me, call, source, input) {
  if (
    (!matches(input, status) && !matches(input, leaving)) ||
    input.id !== call.id ||
    !call.slots.includes(source) ||
    !permitted(net, me, source) ||
    !participants(net, me, call.slots)
  )
    return false
  return true
}
