// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network } from '../protocol/network.js'
import { identity, decode, utf } from '../protocol/events.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
import {
  prepareInbox,
  receiveInbox,
  retireInbox,
  inboxAddresses,
  MissingBase,
} from '../protocol/device-inbox.js'

const service = 'https://device.example/v1/box'
const post = (text) => ({ type: 'post', text, topic: '', place: '' })
const write = async (net, me, body) => net.ingest(await net.make(me, body))
async function setup() {
  const net = new Network()
  const a = await identity()
  const phone = await identity()
  await write(net, a, { type: 'profile', name: 'Phone owner', box: a.box, bio: '' })
  const { id: grant } = await write(net, a, grantDevice(phone.id, phone.box))
  const b = { ...phone, id: a.id, device: phone.id, grant }
  return { a, b, net, grant }
}

test('own devices agree on separate opaque inboxes for each service and direction', async () => {
  const { a, b, net, grant } = await setup()
  const x = await inboxAddresses(net, a, grant, service)
  const y = await inboxAddresses(net, b, a.id, service)
  assert.equal(x.outbound, y.inbound)
  assert.equal(x.inbound, y.outbound)
  assert.notEqual(x.inbound, x.outbound)
  assert.notEqual(x.outbound, (await inboxAddresses(net, a, grant, service + '/other')).outbound)
  for (const key of [x.inbound, x.outbound]) {
    assert.equal(decode(key).length, 32)
    assert.ok(![a.id, b.device, grant, a.box, b.box].includes(key))
  }
  await assert.rejects(inboxAddresses(net, a, a.id, service))
  await assert.rejects(inboxAddresses(net, a, grant, ''))
})

test('a queued replacement includes all unconfirmed changes and merges with concurrent local posts', async () => {
  const { a, b, net, grant } = await setup()
  const laptop = net.copy()
  const local = await write(laptop, a, post('from the laptop'))
  const first = await write(net, b, post('phone post one'))
  const missed = await prepareInbox(net, b, a.id, 'private draft')
  const second = await write(net, b, post('phone post two'))
  const latest = await prepareInbox(net, b, a.id, 'current draft')
  const bytes = Buffer.from(latest.data)
  for (const value of [a.id, a.box, b.device, b.box, grant, first.id, second.id, latest.receipt]) {
    assert.ok(!bytes.includes(value))
    assert.ok(!bytes.includes(decode(value)))
  }
  for (const value of ['current draft', 'phone post', 'Phone owner', b.signKey, b.boxKey])
    assert.ok(!bytes.includes(utf(value)))
  assert.notEqual(latest.receipt, missed.receipt)
  const { next, received, claimed, applicationData, receipt } = await receiveInbox(
    laptop,
    a,
    grant,
    latest.data,
  )
  assert.equal(receipt, latest.receipt)
  assert.equal(applicationData, 'current draft')
  assert.deepEqual(received, [first.id, second.id])
  assert.ok(next.events.has(local.id) && !claimed.has(local.id))
  assert.ok(!laptop.events.has(first.id))
  assert.deepEqual((await receiveInbox(next, a, grant, missed.data)).received, [])
  const after = await write(net, b, post('after a receipt'))
  const delta = await prepareInbox(net, b, a.id, '', latest.tips)
  assert.equal(delta.count, 1)
  assert.deepEqual((await receiveInbox(next, a, grant, delta.data)).received, [after.id])
  await assert.rejects(receiveInbox(laptop, a, grant, delta.data), MissingBase)
  const privateOnly = await prepareInbox(net, b, a.id, 'changed preference', delta.tips)
  assert.equal(privateOnly.count, 0)
  assert.equal(
    (await receiveInbox(net, a, grant, privateOnly.data)).applicationData,
    'changed preference',
  )
})

test('a device update requires its own current peer, correct signature, intact envelope and current grants', async () => {
  const { a, b, net, grant } = await setup()
  const outsider = await identity()
  await write(net, outsider, { type: 'profile', name: 'Other person', box: outsider.box, bio: '' })
  await assert.rejects(prepareInbox(net, a, outsider.id, 'preferences'))
  await assert.rejects(inboxAddresses(net, a, outsider.id, service))
  const { data } = await prepareInbox(net, a, grant, 'test')
  await assert.rejects(receiveInbox(net, a, grant, data))
  const wrong = await prepareInbox(net, { ...a, signKey: outsider.signKey }, grant, 'test')
  await assert.rejects(receiveInbox(net, b, a.id, wrong.data), /signature/)
  for (const offset of [0, 32, 64, 76, 116, data.length - 1]) {
    const changed = data.slice()
    changed[offset] ^= 1
    await assert.rejects(receiveInbox(net, b, a.id, changed))
  }
  const outbound = await prepareInbox(net, b, a.id, 'another test')
  await write(net, a, revokeDevice(net, grant))
  await assert.rejects(receiveInbox(net, b, a.id, data))
  await assert.rejects(receiveInbox(net, a, grant, outbound.data))
  await assert.rejects(prepareInbox(net, a, grant, 'test'))
  await assert.rejects(inboxAddresses(net, a, grant, service))
})

test('only the original can send a stop notice and it contains no later history', async () => {
  const { a, b, net, grant } = await setup()
  const phone = net.copy()
  const { inbound } = await inboxAddresses(phone, b, a.id, service)
  await assert.rejects(retireInbox(net, a, grant, service))
  await write(net, a, revokeDevice(net, grant))
  await write(net, a, post('new post after removal'))
  const { outbound, data } = await retireInbox(net, a, grant, service)
  assert.equal(outbound, inbound)
  assert.deepEqual(await receiveInbox(phone, b, a.id, data), { retire: true })
  assert.equal(phone.devices.get(grant).state, 'active')
  await assert.rejects(retireInbox(net, b, grant, service))
})
