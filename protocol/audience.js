// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { devicesFor } from './devices.js'
import { hash, canon } from './events.js'
import { fingerprint } from './words.js'

// Public information only. A slot is the primary profile ID or the event
// that granted a particular pair of device keys. Neither binding is mutable.
export function activeDevices(net, owner) {
  const person = net.people.get(owner)
  if (!person || net.forks.has(owner)) throw Error('One of these profiles is unavailable.')
  const result = [{ owner, slot: owner, key: owner, box: person.box, since: null }]
  for (const d of devicesFor(net, owner))
    if (d.state === 'active')
      result.push({ owner, slot: d.grant, key: d.key, box: d.box, since: d.since })
  return result
}

export function recipientSlots(net, members) {
  const keys = new Map()
  for (const owner of members)
    for (const device of activeDevices(net, owner)) {
      if (keys.has(device.slot)) throw Error('A device appears more than once.')
      keys.set(device.slot, device.box)
    }
  return keys
}

// An application can keep this immutable list while the person writes or
// reviews a message. It cannot authorize a send or replace path validation.
export function audienceSlots(net, members) {
  return Object.freeze([...recipientSlots(net, members).keys()].sort())
}
export function checkAudience(net, members, expected) {
  const actual = audienceSlots(net, members)
  if (
    !Array.isArray(expected) ||
    expected.length !== actual.length ||
    actual.some((slot, i) => expected[i] !== slot)
  )
    throw Error('The device list changed. Review who can read this and try again.')
}

export function deviceDelta(net, members, previous) {
  const devices = members.flatMap((owner) => activeDevices(net, owner))
  const current = new Set(devices.map((d) => d.slot))
  const prior = new Set(previous ?? current)
  return {
    devices,
    added: devices.filter((d) => !prior.has(d.slot)),
    removed: [...prior].filter((slot) => !current.has(slot)).sort(),
    slots: Object.freeze([...current].sort()),
  }
}

export async function deviceFingerprint(net, owner, slot) {
  const device = activeDevices(net, owner).find((d) => d.slot === slot)
  if (!device) throw Error('This device no longer has access.')
  const { key, box } = device
  const print = fingerprint(
    await hash('llap.device.compare.v1\n' + canon({ owner, slot, key, box })),
  )
  if (!activeDevices(net, owner).some((d) => d.slot === slot && d.key === key && d.box === box))
    throw Error('The device changed. Compare again.')
  return print
}
