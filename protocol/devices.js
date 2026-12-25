// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// A profile's original key is the authority. Each secondary signing device
// gets one linear substream. The original signing secret is never copied.
import { signingKey } from './fields.js'

export const maxDevices = 8
const secondary = new Set(['meet', 'post', 'reply', 'remove', 'vote', 'report', 'app', 'mail'])
export class DeviceInactive extends Error {}
export class DeviceConflict extends Error {}

export function deviceAllowed(type) {
  return secondary.has(type)
}

export function deviceFor(net, owner, key, grant) {
  const entry = net.devices.get(grant)
  return entry?.owner === owner && entry.key === key ? entry : undefined
}
export function currentDevice(net, owner, key, grant) {
  return !net.forks.has(owner) && deviceFor(net, owner, key, grant)?.state === 'active'
}
export function devicesFor(net, owner) {
  return Array.from(net.devices.values()).filter((d) => d.owner === owner)
}
export function grantDevice(key, box) {
  return { type: 'device', action: 'grant', key, box }
}
export function ownsKeys(net, me) {
  if (!me.device) return net.people.get(me.id)?.box === me.box
  return deviceFor(net, me.id, me.device, me.grant)?.box === me.box
}
export function canSign(net, me) {
  if (!ownsKeys(net, me) || net.forks.has(me.id)) return false
  return !me.device || currentDevice(net, me.id, me.device, me.grant)
}

// For two independently verified replicas. This compares one signing chain
// by ancestry, never by clock time, log size or relative order across keys.
export function signingHead(net, owner, slot = owner) {
  if (slot === owner) return net.heads.get(owner)
  const device = net.devices.get(slot)
  if (device?.owner === owner) return device.head
}

export function compareCopies(local, other, owner, slot = owner) {
  if (local.forks.has(owner) || other.forks.has(owner)) return 'conflict'
  const a = signingHead(local, owner, slot)
  const b = signingHead(other, owner, slot)
  if (!a || !b) return 'unknown'
  if (slot !== owner) {
    const states = [local, other].map((net) => net.devices.get(slot).state)
    if (states.includes('revoked')) return 'revoked'
    if (states.includes('conflict')) return 'conflict'
  }
  if (a === b) return 'same'
  if (local.events.has(b)) return 'older'
  if (other.events.has(a)) return 'newer'
  return 'conflict'
}

export function revokeDevice(net, grant) {
  const device = net.devices.get(grant)
  if (!device || device.state === 'revoked') throw Error('This device isn’t active.')
  return {
    type: 'device',
    action: 'revoke',
    grant,
    keep: device.state === 'conflict' ? grant : device.head,
  }
}
export function checkControl(net, e, historical) {
  const { body: b, author } = e
  if (e.v !== 1) throw Error('Use the original device to manage devices.')
  if (b.action === 'grant') {
    // No signature can verify under such a key, so an old grant of one is inert.
    if (!historical && !signingKey(b.key)) throw Error('This device key cannot sign.')
    const prior = devicesFor(net, author)
    if (
      b.key === author ||
      b.box === net.people.get(author).box ||
      prior.some((d) => d.key === b.key || d.box === b.box)
    )
      throw Error('This device key is already in use.')
    if (prior.filter((d) => d.state !== 'revoked').length >= maxDevices)
      throw Error('Remove a device before adding another.')
  } else {
    const grant = net.devices.get(b.grant)
    if (grant?.owner !== author || grant.state === 'revoked')
      throw Error('Unknown or retired device.')
    if (b.keep !== b.grant && net.events.get(b.keep)?.grant !== b.grant)
      throw Error('The device checkpoint is missing.')
  }
}
// A grant found only on a quarantined primary stream can explain a signed
// historical record. It must never become a device or authorize a new write.
export function archivedGrant(net, id) {
  if (!net.archived.has(id)) return
  const e = net.events.get(id)
  if (
    e?.v === 1 &&
    net.forks.has(e.author) &&
    e.body.type === 'device' &&
    e.body.action === 'grant'
  )
    return e
}
export function checkDevice(net, e) {
  const device = deviceFor(net, e.author, e.device, e.grant)
  if (!device) {
    const evidence = archivedGrant(net, e.grant)
    if (evidence?.author !== e.author || evidence.body.key !== e.device)
      throw Error('This key has no matching device permission.')
  }
  if (!deviceAllowed(e.body.type)) throw Error('Use your original device for this action.')
  if (e.prev !== e.grant && net.events.get(e.prev)?.grant !== e.grant)
    throw Error('The previous device record is missing.')
  if (!device || device.state !== 'active' || net.forks.has(e.author))
    throw new DeviceInactive('This device’s access has stopped.')
  if (device.head !== e.prev)
    throw new DeviceConflict('A different version was signed by this device.')
}
export function updateDevice(net, data) {
  net.devices.set(data.grant, Object.freeze(data))
}

export function applyControl(net, e) {
  const b = e.body
  if (b.action === 'grant') {
    updateDevice(net, {
      owner: e.author,
      grant: e.id,
      key: b.key,
      box: b.box,
      head: e.id,
      state: 'active',
      since: e.time,
    })
  } else {
    retire(net, b.grant, b.keep, 'revoked')
  }
}

// A revocation commits to the exact accepted prefix. A clock, delay in
// receiving a revocation or the relay's arrival order cannot extend it.
export function retire(net, grant, keep, state) {
  const entry = net.devices.get(grant)
  const retained = new Set()
  for (let live = keep; live !== grant; live = net.events.get(live).prev) retained.add(live)
  updateDevice(net, { ...entry, head: keep, state })
  let changed = false
  for (const e of net.events.values()) {
    if (e.grant !== grant) continue
    if (retained.has(e.id)) {
      if (net.withdrawn.delete(e.id)) changed = true
    } else if (!net.withdrawn.has(e.id)) {
      net.withdrawn.add(e.id)
      changed = true
    }
  }
  if (changed) net.rebuildDeviceEffects()
}
