// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network } from '../protocol/network.js'
import { identity, encode, decode, utf } from '../protocol/events.js'
import { canSign, revokeDevice } from '../protocol/devices.js'
import {
  devicePrefix,
  deviceFilePrefix,
  startPairing,
  inspectDevice,
  grantFor,
  deviceFile,
  inspectApproval,
  receiveDeviceFile,
} from '../protocol/pairing.js'
const post = (text) => ({ type: 'post', text, place: '', topic: '' })
const send = async (net, me, b) => net.ingest(await net.make(me, b))
async function setup() {
  const me = await identity()
  const net = new Network()
  await send(net, me, { type: 'profile', name: 'Priya', box: me.box, bio: '' })
  const pending = await startPairing()
  const invite = await inspectDevice(pending.code)
  const grant = await send(net, me, grantFor(invite))
  return { net, me, pending, invite, grant }
}
test('device pairing checks both screens, independent secrets, expiry and single confirmation', async (t) => {
  const { me, net, pending, invite, grant } = await setup()
  assert.deepEqual(invite.print, pending.print)
  const { file, print } = await deviceFile(net, me, grant.id, 'personal note', pending.code)
  for (const item of [
    me.signKey,
    me.boxKey,
    pending.me.signKey,
    pending.me.boxKey,
    'personal note',
    'Priya',
  ])
    assert.ok(!file.includes(item) && !pending.code.includes(item))
  const received = await inspectApproval(file, pending)
  assert.deepEqual(received.print, print)
  assert.notDeepEqual(received.print, pending.print)
  assert.equal(received.applicationData, 'personal note')
  assert.equal(received.me.id, me.id)
  assert.equal(received.me.device, pending.me.id)
  assert.equal(received.me.grant, grant.id)
  assert.equal(received.me.signKey, pending.me.signKey)
  assert.notEqual(received.me.boxKey, me.boxKey)
  assert.equal(received.me.boxKey, pending.me.boxKey)
  assert.ok(canSign(received.net, received.me))
  await assert.rejects(receiveDeviceFile(file, received.net, received.me))
  received.confirm()
  assert.throws(() => received.confirm())
  await assert.rejects(inspectApproval(file, pending))
  const then = Date.now
  t.after(() => {
    Date.now = then
  })
  Date.now = () => invite.request.until + 1
  await assert.rejects(inspectDevice(pending.code))
  assert.throws(() => grantFor(invite))
  await assert.rejects(deviceFile(net, me, grant.id, '', pending.code))
})
test('private updates merge separate histories and stop accepting the old grant on revocation', async () => {
  const { me, net, pending, grant } = await setup()
  const approval = await deviceFile(net, me, grant.id, '', pending.code)
  const other = await inspectApproval(approval.file, pending)
  other.confirm()
  const first = await send(net, me, post('Primary'))
  const second = await send(other.net, other.me, post('Secondary'))
  const a = (await deviceFile(other.net, other.me, me.id, 'a draft')).file
  await assert.rejects(receiveDeviceFile(a, other.net, other.me))
  const merged = await receiveDeviceFile(a, net, me)
  assert.equal(merged.from, grant.id)
  assert.equal(merged.records.length, 1)
  assert.equal(merged.applicationData, 'a draft')
  assert.equal(merged.source.tip, other.net.tip)
  assert.ok(!merged.source.events.has(first.id))
  assert.ok(merged.source.events.has(second.id))
  assert.ok(merged.next.events.has(first.id) && merged.next.events.has(second.id))
  assert.equal((await receiveDeviceFile(a, merged.next, me)).records.length, 0)
  assert.ok(!net.events.has(second.id))
  const b = (await deviceFile(merged.next, me, grant.id, 'bookmarks')).file
  const back = await receiveDeviceFile(b, other.net, other.me)
  assert.equal(back.applicationData, 'bookmarks')
  assert.equal(back.next.forks.size, 0)
  assert.equal(back.records.length, 1)
  await send(net, me, revokeDevice(net, grant.id))
  await assert.rejects(receiveDeviceFile(a, net, me))
  await assert.rejects(deviceFile(net, me, grant.id, 'anything'))
})
test('activation requires the exact signed request and recipient even when two devices start together', async () => {
  const { me, net, pending, grant } = await setup()
  const second = await startPairing()
  const approval = await deviceFile(net, me, grant.id, '', pending.code)
  const raw = JSON.parse(utfToString(decode(pending.code.slice(devicePrefix.length))))
  raw.nonce = second.request.nonce
  await assert.rejects(inspectDevice(devicePrefix + encode(utf(JSON.stringify(raw)))))
  await assert.rejects(inspectApproval(approval.file, second))
  await assert.rejects(deviceFile(net, me, grant.id, '', second.code))
  await assert.rejects(deviceFile(net, me, me.id, ''))
  const data = JSON.parse(approval.file.slice(deviceFilePrefix.length))
  for (const change of [
    { to: me.id },
    { request: null },
    { signer: second.me.id },
    { unknown: 1 },
    { box: { ...data.box, salt: pending.me.id } },
  ])
    await assert.rejects(
      inspectApproval(deviceFilePrefix + JSON.stringify({ ...data, ...change }), pending),
    )
  assert.equal((await inspectApproval(approval.file, pending)).me.id, me.id)
})
function utfToString(bytes) {
  return new TextDecoder().decode(bytes)
}
