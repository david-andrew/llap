// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network, wireOf } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
import {
  locks,
  allowLock,
  cancelLock,
  requestLock,
  lockDevice,
  lockStatus,
} from '../protocol/locks.js'

async function setup() {
  const net = new Network()
  const send = async (person, body) => net.ingest(await net.make(person, body))
  const [a, b, c] = await Promise.all([identity(), identity(), identity()])
  for (const [i, p] of [a, b, c].entries())
    await send(p, { type: 'profile', name: 'Tester ' + i, bio: '', box: p.box })
  const meet = async (one, two) => {
    for (const [from, to] of [
      [one, two],
      [two, one],
    ])
      await send(from, { type: 'meet', to: to.id, epoch: net.epoch(from.id, to.id) })
  }
  await meet(a, b)
  await meet(b, c)
  const device = async (root) => {
    const key = await identity()
    const grant = await send(root, grantDevice(key.id, key.box))
    return { ...key, id: root.id, device: key.id, grant: grant.id }
  }
  const phone = await device(a)
  const read = () => lockStatus(net)
  return { a, b, c, net, send, meet, phone, device, read }
}
test('a direct contact can lock only the authorizing device, once, in either arrival order', async () => {
  const { a, b, c, phone, net, send, read } = await setup()
  assert.throws(() => allowLock(net, a, c.id))
  const before = net.copy()
  const permission = await send(phone, allowLock(net, phone, b.id))
  assert.throws(() => allowLock(net, phone, b.id))
  assert.throws(() => requestLock(net, c, permission.id))
  const action = await send(b, requestLock(net, b, permission.id))
  const expected = new Map([[permission.id, { owner: a.id, slot: phone.grant, helper: b.id }]])
  assert.deepEqual(read().requests, expected)
  assert.throws(() => requestLock(net, b, permission.id))
  await before.ingest(wireOf(action))
  assert.equal(lockStatus(before).requests.size, 0)
  await before.ingest(wireOf(permission))
  assert.deepEqual(lockStatus(before).requests, expected)
  await send(b, locks.event({ type: 'lock', permission: permission.id }))
  assert.deepEqual(read().requests, expected)
  assert.equal(net.canMessage(a.id, b.id), true)
  assert.equal(net.devices.get(phone.grant).state, 'active')
  const again = await send(phone, allowLock(net, phone, b.id))
  assert.equal(read().permissions.get(again.id).used, false)
})
test('unrelated requests, invalid shapes and cancellations from other devices have no power', async () => {
  const { a, b, c, phone, net, send, read, device } = await setup()
  const other = await device(a)
  const permission = (await send(a, allowLock(net, a, b.id))).id
  assert.throws(() => cancelLock(net, phone, permission))
  for (const author of [b, c, phone])
    await send(author, locks.event({ type: 'cancel', permission }))
  await send(c, locks.event({ type: 'lock', permission }))
  await send(a, { type: 'app', namespace: locks.namespace, data: '{"type":"allow","type":"lock"}' })
  await send(b, {
    type: 'app',
    namespace: locks.namespace,
    data: JSON.stringify({ type: 'lock', permission, force: true }),
  })
  assert.throws(() => locks.event({ type: 'allow', helper: b.id, epoch: [], device: other.grant }))
  assert.throws(() => locks.event({ type: 'allow', helper: b.id, epoch: [a.id, a.id] }))
  assert.equal(read().requests.size, 0)
  assert.equal(read().permissions.size, 1)
  const stale = requestLock(net, b, permission)
  await send(a, cancelLock(net, a, permission))
  await send(b, stale)
  assert.equal(read().permissions.size, 0)
  assert.equal(read().requests.size, 0)
  const onPhone = await send(phone, allowLock(net, phone, b.id))
  await send(a, cancelLock(net, a, onPhone.id))
  assert.equal(read().permissions.size, 0)
})
test('an old permission stays expired after meeting again and after device removal', async () => {
  const { a, b, phone, net, send, meet, device, read } = await setup()
  const key = await device(b)
  const permission = (await send(phone, allowLock(net, phone, b.id))).id
  const help = requestLock(net, key, permission)
  await send(a, { type: 'cut', to: b.id, block: false })
  await send(key, help)
  await meet(a, b)
  assert.equal(read().permissions.size, 0)
  assert.equal(read().requests.size, 0)
  const next = await send(phone, allowLock(net, phone, b.id))
  await send(key, requestLock(net, key, next.id))
  assert.equal(read().requests.size, 1)
  await send(b, revokeDevice(net, key.grant))
  assert.equal(read().requests.size, 0)
  await send(a, revokeDevice(net, phone.grant))
  assert.equal(read().permissions.size, 0)
})
test('only the original can request a lock or single method removal on its own linked device', async () => {
  const { a, b, phone, net, send, device, read } = await setup()
  const method = (await identity()).id
  const other = await device(a)
  for (const p of [b, phone, other]) {
    assert.throws(() => lockDevice(net, p, phone.grant))
    await send(p, locks.event({ type: 'lock-device', device: phone.grant }))
  }
  assert.equal(read().requests.size, 0)
  assert.throws(() => lockDevice(net, a, phone.grant, 'name'))
  const event = await send(a, lockDevice(net, a, phone.grant, method))
  assert.deepEqual(read().requests.get(event.id), { owner: a.id, slot: phone.grant, method })
  await send(a, lockDevice(net, a, phone.grant))
  assert.equal(read().requests.size, 2)
  await send(a, revokeDevice(net, phone.grant))
  assert.equal(read().requests.size, 0)
})
