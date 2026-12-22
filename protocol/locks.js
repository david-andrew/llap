// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { extension } from './extensions.js'
import { matches, literal, id, sortedKeys } from './fields.js'
import { parseJson } from './codec.js'
import { canSign, currentDevice } from './devices.js'

const epoch = (list) => sortedKeys(list, 0, 2, (key) => key)
function parse(value) {
  if (
    matches(value, { type: literal('allow'), helper: id, epoch }) ||
    matches(value, { type: literal('cancel'), permission: id }) ||
    matches(value, { type: literal('lock'), permission: id }) ||
    matches(value, { type: literal('lock-device'), device: id }, { method: id })
  )
    return value
  throw Error('Invalid lock request.')
}
export const locks = extension('llap.locks.v1', parse)

function direct(net, owner, helper) {
  return owner !== helper && net.edges.get(owner)?.has(helper) && !net.blocked(owner, helper)
}

// Recompute from verified history. Decisions depend on the signing keys,
// exact permission and current meeting epoch, never delivery order or clocks.
export function lockStatus(net) {
  const permissions = new Map()
  const requests = new Map()
  const actions = []
  for (const e of net.activeEvents()) {
    const { body, author, id, grant } = e
    if (body.type !== 'app' || body.namespace !== locks.namespace) continue
    let v
    try {
      v = parse(parseJson(body.data, 16384))
    } catch {
      continue
    }
    if (v.type === 'allow') {
      if (grant && !currentDevice(net, author, e.device, grant)) continue
      if (!direct(net, author, v.helper) || net.epoch(author, v.helper).join() !== v.epoch.join())
        continue
      permissions.set(id, {
        id,
        owner: author,
        slot: grant ?? author,
        helper: v.helper,
        used: false,
      })
    } else if (v.type === 'lock-device') {
      const target = net.devices.get(v.device)
      if (!grant && target?.owner === author && target.state === 'active')
        requests.set(id, { owner: author, slot: v.device, method: v.method })
    } else actions.push({ e, v })
  }
  for (const { e, v } of actions) {
    const p = permissions.get(v.permission)
    if (!p) continue
    if (v.type === 'cancel') {
      // Preserve a valid cancellation in the accepted prefix of a retired device.
      if (e.author === p.owner && (!e.grant || e.grant === p.slot)) permissions.delete(p.id)
    } else if (
      e.author === p.helper &&
      (!e.grant || currentDevice(net, e.author, e.device, e.grant))
    )
      p.used = true
  }
  // One receipt per permission, even if several helpers' devices responded.
  for (const p of permissions.values()) {
    if (p.used) requests.set(p.id, { owner: p.owner, slot: p.slot, helper: p.helper })
  }
  return { permissions, requests }
}

export function allowLock(net, me, helper) {
  if (!canSign(net, me) || !direct(net, me.id, helper))
    throw Error('Choose someone you are directly linked to.')
  const slot = me.grant ?? me.id
  for (const p of lockStatus(net).permissions.values()) {
    if (p.slot === slot && p.helper === helper && !p.used)
      throw Error('This person can already help.')
  }
  return locks.event({ type: 'allow', helper, epoch: net.epoch(me.id, helper) })
}
export function cancelLock(net, me, permission) {
  const p = lockStatus(net).permissions.get(permission)
  if (!canSign(net, me) || p?.owner !== me.id || (me.grant && me.grant !== p.slot) || p.used)
    throw Error('This permission is no longer available.')
  return locks.event({ type: 'cancel', permission })
}
export function requestLock(net, me, permission) {
  const p = lockStatus(net).permissions.get(permission)
  if (!canSign(net, me) || p?.helper !== me.id || p.used)
    throw Error('This person needs to choose you first.')
  return locks.event({ type: 'lock', permission })
}
export function lockDevice(net, me, device, method) {
  const target = net.devices.get(device)
  if (!canSign(net, me) || me.grant || target?.owner !== me.id || target.state !== 'active')
    throw Error('Use the original device to lock a linked device.')
  return locks.event({ type: 'lock-device', device, ...(method === undefined ? {} : { method }) })
}
