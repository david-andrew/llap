// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network } from '../protocol/network.js'
import { identity, decode } from '../protocol/events.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
import { handshake, permitted, roomFor } from '../protocol/live.js'

const send = async (net, me, b) => net.ingest(await net.make(me, b))
async function family() {
  const net = new Network()
  const [a, b, c, d] = await Promise.all(Array.from({ length: 4 }, identity))
  for (const who of [a, b, c])
    await send(net, who, { type: 'profile', name: 'Alex', bio: '', box: who.box })
  for (const [who, other] of [
    [a, b],
    [b, a],
  ])
    await send(net, who, { type: 'meet', to: other.id, epoch: [] })
  const grant = await send(net, a, grantDevice(d.id, d.box))
  return { a, b, c, d: { ...d, id: a.id, device: d.id, grant: grant.id }, net }
}
test('current linked profiles and authorized sibling devices authenticate both descriptions once', async () => {
  const { a, b, d, net } = await family()
  assert.match(await roomFor(a.id), /^[A-Z2-7]{12}$/)
  assert.notEqual(await roomFor(a.id), await roomFor(d.grant))
  for (const [here, there] of [
    [a, b],
    [b, d],
    [a, d],
    [d, a],
  ]) {
    const host = handshake(net, here)
    const guest = handshake(net, there, here.grant ?? here.id, host.challenge)
    assert.equal(host.peer, undefined)
    const knock = await guest.write()
    assert.equal(await host.read(knock), '')
    assert.equal(host.peer.owner, there.id)
    assert.equal(host.peer.slot, there.grant ?? there.id)
    const text = 'v=0\r\ns=Test description\r\n' + 'x'.repeat(24000)
    const offer = await host.write(text)
    const wire = new TextDecoder().decode(decode(offer))
    for (const value of [
      'description',
      here.id,
      there.id,
      here.signKey,
      here.boxKey,
      there.signKey,
      there.boxKey,
    ])
      assert.ok(!wire.includes(value))
    assert.equal(await guest.read(offer), text)
    const reply = await guest.write('v=0\r\ns=answer\r\n')
    assert.ok(guest.complete && !host.complete)
    assert.equal(await host.read(reply), 'v=0\r\ns=answer\r\n')
    assert.ok(host.complete)
    await assert.rejects(host.read(reply))
  }
})
test('fresh room challenges and transcript steps keep simultaneous attempts distinct', async () => {
  const { a, b, c, net } = await family()
  const host = handshake(net, a),
    other = handshake(net, a)
  assert.equal(permitted(net, a, c.id), false)
  assert.throws(() => handshake(net, c, a.id, host.challenge))
  const guest = handshake(net, b, a.id, host.challenge)
  const knock = await guest.write()
  await assert.rejects(other.read(knock))
  await assert.rejects(host.write('early'))
  await host.read(knock)
  const offer = await host.write('session one')
  const parallel = handshake(net, b, a.id, host.challenge)
  await parallel.write()
  await assert.rejects(parallel.read(offer))
  await guest.read(offer)
  const answer = await guest.write('session one answer')
  await send(net, b, { type: 'cut', to: a.id, block: true })
  await assert.rejects(host.read(answer))
  assert.equal(host.complete, false)
  assert.equal(permitted(net, a, b.id), false)
})
test('the original can withdraw a grant while a call is being set up and expired attempts stop', async (t) => {
  const { a, d, net } = await family()
  const host = handshake(net, a)
  const guest = handshake(net, d, a.id, host.challenge)
  await host.read(await guest.write())
  await send(net, a, revokeDevice(net, d.grant))
  await assert.rejects(host.write('offer'))
  assert.throws(() => handshake(net, d))
  const fresh = handshake(net, a)
  const before = Date.now
  t.after(() => {
    Date.now = before
  })
  Date.now = () => before() + 61000
  await assert.rejects(fresh.read('unused'), /no longer/)
})

import { fragments, assemble } from '../protocol/rendezvous.js'
test('connection descriptions fit the small room frames and require all pieces in order', () => {
  const next = assemble()
  for (const size of [1, 3399, 3400, 3401, 64001, 124000]) {
    const input = 's'.repeat(size)
    const frames = fragments(input)
    for (const frame of frames) {
      assert.ok(('invite 1234567890123456 ' + frame).length < 4096)
      assert.equal(next(frame), frame === frames.at(-1) ? input : null)
    }
  }
  assert.throws(() => fragments('a'.repeat(124001)))
  assert.throws(() => next('1.2.bad'))
  assert.throws(() => assemble()('0.2.short'))
  assert.throws(() => assemble()('0.99.' + 'x'.repeat(3400)))
})

test('a temporary diagnostic address opens only a data channel without any profile or device permission', async () => {
  const { diagnosticViewer, diagnosticSource } = await import('../protocol/live.js')
  const receiver = await diagnosticViewer()
  assert.deepEqual(Object.keys(receiver.address).sort(), ['box', 'key', 'until', 'v'])
  const sender = await diagnosticSource(structuredClone(receiver.address))
  assert.equal(sender.hash, receiver.hash)
  const host = receiver.start()
  const guest = sender.start(host.challenge)
  for (const session of [host, guest]) {
    assert.equal(session.dataOnly, true)
    assert.equal(session.channelLabel, 'llap-diagnostic/1')
  }
  assert.equal(await host.read(await guest.write()), '')
  assert.equal(await guest.read(await host.write('offer')), 'offer')
  assert.equal(await host.read(await guest.write('answer')), 'answer')
  assert.equal(guest.peer.key, receiver.address.key)
  assert.equal(guest.peer.box, receiver.address.box)
  assert.ok(host.complete && guest.complete)
  assert.ok(!host.peer.owner && !guest.peer.owner)
  assert.notEqual((await diagnosticViewer()).hash, receiver.hash)
  await assert.rejects(diagnosticSource({ ...receiver.address, until: Date.now() - 1 }), /expired/)
  await assert.rejects(diagnosticSource({ ...receiver.address, profile: 'unrelated' }))
  await assert.rejects(diagnosticSource({ ...receiver.address, until: Date.now() + 86400000 }))
})

test('room relay requires a pinned endpoint, secure service and well formed temporary login', async () => {
  const { roomRelay } = await import('../protocol/rendezvous.js')
  const url = 'wss://match.example.org',
    pin = 'turn:match.example.org:3478'
  const line = 'turn ' + pin + ' test-user test-credential'
  assert.deepEqual(roomRelay(url, pin, line), {
    urls: [pin, pin + '?transport=tcp'],
    username: 'test-user',
    credential: 'test-credential',
  })
  for (const invalid of [
    line + ' extra',
    line.replace(pin, 'turn:other.example.org:3478'),
    line.replace(' test-user', ''),
    line + '\n',
    line.repeat(30),
  ])
    assert.equal(roomRelay(url, pin, invalid), undefined)
  assert.equal(roomRelay(url, undefined, line), undefined)
  assert.equal(roomRelay('wss://other.example.org', pin, line), undefined)
  assert.equal(roomRelay('ws://match.example.org', pin, line), undefined)
})
