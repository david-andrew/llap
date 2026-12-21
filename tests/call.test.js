// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { identity } from '../protocol/events.js'
import { Network } from '../protocol/network.js'
import { invite, readControl, readInvitation, allowedControl } from '../protocol/call.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
async function setup() {
  const [a, b, c, d] = await Promise.all(Array.from({ length: 4 }, identity))
  const n = new Network()
  const send = async (me, body) => n.ingest(await n.make(me, body))
  for (const me of [a, b, c])
    await send(me, { type: 'profile', name: 'Person', box: me.box, bio: '' })
  for (const friend of [b, c]) {
    await send(a, { type: 'meet', to: friend.id, epoch: [] })
    await send(friend, { type: 'meet', to: a.id, epoch: [] })
  }
  const grant = await send(a, grantDevice(d.id, d.box))
  const linked = { ...d, device: d.id, id: a.id, grant: grant.id }
  return { n, send, a, b, c, linked }
}
test('an invitation binds the exact devices, host and requested mode across the whole group', async () => {
  const { n, a, b, c, linked } = await setup()
  const call = await invite(n, linked, [c.id, linked.grant, b.id], true)
  assert.deepEqual(await readInvitation(n, b, linked.grant, call), call)
  assert.deepEqual(await readInvitation(n, c, linked.grant, call), call)
  await assert.rejects(readInvitation(n, a, linked.grant, call))
  await assert.rejects(readInvitation(n, b, c.id, call))
  await assert.rejects(readInvitation(n, b, linked.grant, { ...call, video: false }))
  await assert.rejects(
    readInvitation(n, b, linked.grant, { ...call, slots: call.slots.filter((k) => k !== c.id) }),
  )
  await assert.rejects(invite(n, a, [a.id, linked.grant, b.id], true))
  await assert.rejects(invite(n, a, [a.id, b.id, b.id], false))
})
test('a join requires the same call and current membership, including after blocks or removal', async () => {
  const { n, send, a, b, c, linked } = await setup()
  const call = await invite(n, linked, [linked.grant, b.id, c.id], false)
  const data = readControl({ v: 1, kind: 'join', id: call.id, mic: true, video: false })
  assert.ok(allowedControl(n, linked, call, b.id, data))
  assert.ok(!allowedControl(n, linked, call, a.id, data))
  assert.ok(!allowedControl(n, linked, call, b.id, { ...data, id: c.id }))
  assert.throws(() => readControl({ ...data, host: b.id }))
  const direct = await invite(n, linked, [linked.grant, b.id], true)
  await send(b, { type: 'cut', to: c.id, block: true })
  assert.ok(!allowedControl(n, linked, call, b.id, data))
  await assert.rejects(readInvitation(n, b, linked.grant, call))
  await send(a, revokeDevice(n, linked.grant))
  await assert.rejects(readInvitation(n, b, linked.grant, direct))
})
