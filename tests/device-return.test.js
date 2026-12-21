// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { revokeDevice } from '../protocol/devices.js'
import { startPairing, deviceFile, grantFor, inspectApproval } from '../protocol/pairing.js'
import { approvalReceiver, approvalSender, handshake } from '../protocol/live.js'
import { receiveApproval, sendApproval } from '../protocol/device-return.js'

async function setup() {
  const net = new Network()
  const me = await identity()
  const send = async (body) => net.ingest(await net.make(me, body))
  await send({ type: 'profile', name: 'Rowan', box: me.box, bio: '' })
  const pending = await startPairing()
  const grant = (await send(grantFor(pending))).id
  const { file } = await deviceFile(net, me, grant, 'my saved places', pending.code)
  const sender = await approvalSender(net, me, grant, pending.code, file)
  const receiver = await approvalReceiver(pending)
  return { pending, me, net, send, grant, file, sender, receiver }
}

test('the enrollment channel binds both endpoints, the request and its active grant without giving live access', async () => {
  const { pending, net, me, file, sender, receiver } = await setup()
  const before = net.tip
  const host = receiver.start(),
    guest = sender.start(host.challenge)
  assert.equal(sender.hash, receiver.hash)
  assert.equal(host.channelLabel, 'llap-device/1')
  assert.ok(guest.dataOnly && host.dataOnly)
  assert.throws(() => handshake(net, pending.me))
  const knock = await guest.write()
  assert.equal(await host.read(knock), '')
  assert.equal(host.peer.key, me.id)
  assert.equal(host.peer.box, me.box)
  assert.equal(guest.peer.key, pending.me.id)
  assert.equal(guest.peer.box, pending.me.box)
  assert.equal(await guest.read(await host.write('offer')), 'offer')
  assert.equal(await host.read(await guest.write('answer')), 'answer')
  assert.ok(host.complete && guest.complete)
  assert.equal(net.tip, before)
  const checked = await inspectApproval(file, pending)
  assert.equal(checked.applicationData, 'my saved places')
  assert.ok(receiver.valid())
  checked.confirm()
  assert.ok(!receiver.valid())
  assert.ok(!host.allowed())
  await assert.rejects(approvalReceiver(pending))
})
test('returning an approval requires a current matching grant, and never carries a routine sync file', async () => {
  const { me, net, send, grant, pending, file, sender, receiver } = await setup()
  const other = await startPairing()
  await assert.rejects(approvalSender(net, me, grant, other.code, file))
  const normal = await deviceFile(net, me, grant, '')
  await assert.rejects(approvalSender(net, me, grant, pending.code, normal.file))
  await assert.rejects(approvalReceiver({ ...pending, me: other.me }))
  const host = receiver.start()
  const guest = sender.start(host.challenge)
  await host.read(await guest.write())
  await send(revokeDevice(net, grant))
  assert.ok(!sender.valid())
  await assert.rejects(guest.read(await host.write('offer')))
  await assert.rejects(approvalSender(net, me, grant, pending.code, file))
})
test('either side can cancel before any socket opens, keeping the file fallback usable', async (t) => {
  const { me, net, grant, pending, file, sender, receiver } = await setup()
  const options = { signal: AbortSignal.abort() }
  await assert.rejects(sendApproval(net, me, grant, pending.code, file, options), {
    name: 'AbortError',
  })
  await assert.rejects(receiveApproval(pending, options), { name: 'AbortError' })
  assert.ok((await inspectApproval(file, pending)).print)
  const before = Date.now
  t.after(() => {
    Date.now = before
  })
  Date.now = () => pending.request.until
  assert.ok(!receiver.valid() && !sender.valid())
  assert.throws(() => receiver.start())
})
