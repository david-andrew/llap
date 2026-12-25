// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { identity, encrypt } from '../protocol/events.js'
import { Network, wireOf } from '../protocol/network.js'
import {
  pack,
  unpack,
  readTransferText,
  transferText,
  merge,
  transferBytes,
} from '../protocol/transfer.js'
import { TransferLimit } from '../protocol/codec.js'

async function newUser(name, net = new Network()) {
  const user = await identity()
  await net.ingest(await net.make(user, { type: 'profile', name, box: user.box, bio: '' }))
  return { net, user }
}
async function meet(net, a, b, time = Date.now()) {
  return net.ingest(
    await net.make(a, { type: 'meet', to: b.id, epoch: net.epoch(a.id, b.id) }, time),
  )
}
async function visit(net, guest) {
  const { next } = await merge(net, guest)
  net.replace(next)
}
test('two offline browsers exchange signed packets and complete reciprocal links', async () => {
  const { net: a, user: alice } = await newUser('Alice'),
    { net: b, user: bob } = await newUser('Bob')
  async function scan(into, other, sender) {
    const data = await pack(other, sender)
    const code = await transferText(data)
    assert.ok(code.length < 2000)
    assert.ok(!JSON.stringify(data).includes(sender.boxKey))
    assert.ok(!JSON.stringify(data).includes(sender.signKey))
    const packet = await readTransferText(code)
    assert.equal(packet.sender, sender.id)
    await visit(into, packet.net)
  }
  await scan(a, b, bob)
  assert.equal(a.paths(alice.id).size, 1)
  await meet(a, alice, bob)
  await scan(b, a, alice)
  assert.ok(b.pending(alice.id, bob.id))
  assert.equal(b.canMessage(alice.id, bob.id), false)
  await meet(b, bob, alice)
  await scan(a, b, bob)
  assert.equal(a.canMessage(alice.id, bob.id), true)
  assert.equal(b.canMessage(alice.id, bob.id), true)
  const before = a.tip
  await scan(a, b, bob)
  assert.equal(a.tip, before)
})
test('altered transfer data, sender substitution and extra fields are rejected', async () => {
  const { net: a, user: alice } = await newUser('Alice'),
    { user: bob } = await newUser('Bob', a)
  const transfer = await pack(a, alice)
  for (const broken of [
    { sender: bob.id },
    { signature: 'q'.repeat(86) },
    { events: transfer.events.slice(1) },
    { events: [...transfer.events].reverse() },
    { extra: 'ignore this' },
    { events: transfer.events.map((e) => ({ ...e, time: 0 })) },
  ])
    await assert.rejects(unpack(JSON.stringify({ ...transfer, ...broken })))
})
test('an offline unlink outranks an earlier confirmation, without dropping later author records', async () => {
  const { net: a, user: alice } = await newUser('Alice'),
    { user: bob } = await newUser('Bob', a)
  await meet(a, alice, bob)
  await meet(a, bob, alice)
  const b = a.copy()
  await a.ingest(await a.make(alice, { type: 'cut', to: bob.id, block: true }))
  const stale = await meet(b, bob, alice)
  const dm = await b.ingest(
    await b.make(bob, await encrypt(bob, alice.id, alice.box, 'from the other copy')),
  )
  await b.ingest(await b.make(bob, { type: 'profile', name: 'Robert', box: bob.box, bio: '' }))
  await visit(a, b)
  await visit(b, a)
  for (const view of [a, b]) {
    assert.equal(view.canMessage(alice.id, bob.id), false)
    assert.equal(view.people.get(bob.id)?.name, 'Robert')
    assert.ok(view.blocked(alice.id, bob.id))
    assert.equal(view.forks.size, 0)
  }
  assert.ok(a.archived.has(stale.id))
  // The message keeps its place on both copies. Neither can deliver it.
  for (const view of [a, b]) assert.equal(view.archived.has(dm.id), false)
  const restored = (await unpack(JSON.stringify(await pack(a, alice)))).net
  assert.deepEqual(restored.archived, a.archived)
  assert.equal(restored.canMessage(alice.id, bob.id), false)
})
test('two signed successors freeze only their author, regardless of arrival order', async () => {
  const { net: a, user: alice } = await newUser('Alice'),
    { user: bob } = await newUser('Bob', a),
    { user: cy } = await newUser('Cy', a)
  await meet(a, alice, bob)
  await meet(a, bob, alice)
  await meet(a, alice, cy)
  await meet(a, cy, alice)
  const b = a.copy()
  const one = await a.ingest(await a.make(bob, { type: 'post', text: 'v1', topic: '', place: '' }))
  const two = await b.ingest(await b.make(bob, { type: 'post', text: 'v2', topic: '', place: '' }))
  await assert.rejects(a.ingest(wireOf(two), true))
  assert.equal(a.forks.size, 0)
  await visit(a, b)
  await visit(b, a)
  for (const replica of [a, b]) {
    assert.deepEqual(replica.forks.get(bob.id), [one.id, two.id].sort())
    assert.equal(replica.canMessage(alice.id, bob.id), false)
    assert.equal(replica.canMessage(alice.id, cy.id), true)
    assert.ok(![...replica.activeEvents()].some((e) => e.author === bob.id))
    await assert.rejects(replica.make(bob, { type: 'cut', to: alice.id, block: false }))
  }
})
test('identical sets of confirmations produce identical recheck timestamps after independent interleavings', async () => {
  const { net: a, user: x } = await newUser('X'),
    { user: y } = await newUser('Y', a)
  const b = a.copy()
  const now = Date.now()
  await meet(a, x, y, now - 300)
  await meet(a, x, y, now)
  await meet(b, y, x, now - 200)
  await meet(b, y, x, now - 100)
  await visit(a, b)
  await visit(b, a)
  assert.deepEqual([...a.checked.entries()].sort(), [...b.checked.entries()].sort())
  assert.equal(a.checked.get(x.id + '/' + y.id), now)
  assert.ok(b.renewed.has(y.id + '/' + x.id))
})

test('an import that would leave a history too large to share is refused whole', async () => {
  const { net: mine, user: me } = await newUser('Mira')
  const { net: theirs, user: other } = await newUser('Junk')
  const image = 'data:image/jpeg;base64,' + 'A'.repeat(419976)
  const photo = { type: 'post', text: 'x', topic: '', place: '', image, alt: '' }
  for (let i = 0; i < 59; i++) await theirs.ingest(await theirs.make(other, photo))
  // The first file fits beside the local history. A second like it would not.
  const { next } = await merge(mine, (await unpack(JSON.stringify(await pack(theirs, other)))).net)
  assert.ok(transferBytes(next) < 24 * 1024 * 1024)
  await pack(next, me)
  const more = new Network()
  const stranger = await identity()
  await more.ingest(
    await more.make(stranger, { type: 'profile', name: 'More', bio: '', box: stranger.box }),
  )
  await more.ingest(await more.make(stranger, photo))
  const tip = next.tip
  await assert.rejects(merge(next, more), TransferLimit)
  assert.equal(next.tip, tip)
  await pack(next, me)
  // A relay view is never packed and keeps following its relay.
  const { next: view } = await merge(next, more, { bounded: false })
  assert.equal(view.events.size, next.events.size + 2)
  await assert.rejects(pack(view, me), /too large/)
  // A copy that was already past the limit can still receive what it is missing.
  const { net: third } = await newUser('Late')
  assert.equal((await merge(view, third)).records.length, 1)
})
