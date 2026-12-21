// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { identity, sign, verify } from '../protocol/events.js'
import { Network, wireOf } from '../protocol/network.js'
import {
  grantDevice,
  revokeDevice,
  canSign,
  ownsKeys,
  devicesFor,
  signingHead,
  compareCopies,
  maxDevices,
} from '../protocol/devices.js'
import { pack, unpack, merge, transferText, readTransferText } from '../protocol/transfer.js'
import { challenge, answerRequest } from '../protocol/membership.js'

async function send(net, as, b, time) {
  return net.ingest(await net.make(as, b, time))
}
function post(text) {
  return { type: 'post', text, topic: '', place: '' }
}
async function setup() {
  const net = new Network(),
    root = await identity(),
    peer = await identity()
  for (const [key, name] of [
    [root, 'Dana'],
    [peer, 'Casey'],
  ])
    await send(net, key, { type: 'profile', name, box: key.box, bio: '' })
  const add = async () => {
    const key = await identity()
    const g = await send(net, root, grantDevice(key.id, key.box))
    return { ...key, id: root.id, device: key.id, grant: g.id }
  }
  const secondary = await add()
  return { net, root, peer, secondary, add }
}
const ids = (net) => [...net.activeEvents()].map((e) => e.id).sort()
test('compare a backup and a peer by signing chain even across clock skew and unrelated records', async () => {
  const { net, root, secondary, peer } = await setup()
  const before = net.copy()
  const owner = root.id,
    grant = secondary.grant
  const compare = (other, slot = owner) => compareCopies(net, other, owner, slot)
  assert.equal(compare(new Network()), 'unknown')
  assert.equal(compare(before, peer.id), 'unknown')
  assert.equal(signingHead(before, owner, grant), grant)
  await send(net, peer, post('Unrelated news'))
  assert.equal(compare(before), 'same')
  await send(net, secondary, post('From a phone'), 1)
  assert.equal(compare(before), 'same')
  assert.equal(compare(before, grant), 'older')
  await send(before, root, post('From a laptop'), 2)
  assert.equal(compare(before), 'newer')
  await send(before, secondary, post('Separate draft'), 3)
  assert.equal(compare(before, grant), 'conflict')
  await send(net, root, post('A different laptop history'), 4)
  assert.equal(compare(before), 'conflict')
  const revoked = net.copy()
  await send(revoked, root, revokeDevice(revoked, grant))
  assert.equal(compare(revoked, grant), 'revoked')
  assert.equal(compare(revoked), 'newer')
})
test('independent device chains let two offline devices write and exchange updates without a profile fork', async () => {
  const { net, root, secondary, add } = await setup()
  const third = await add()
  const b = net.copy(),
    c = net.copy()
  const one = await send(net, root, post('One'))
  const two = await send(b, secondary, post('Two'))
  const three = await send(c, third, post('Three'))
  assert.equal(two.v, 2)
  assert.equal(two.prev, secondary.grant)
  assert.equal(two.author, root.id)
  assert.equal(two.device, secondary.device)
  assert.equal(three.prev, third.grant)
  assert.equal((await verify(wireOf(two))).author, root.id)
  const transfer = await pack(b, secondary)
  for (const value of [root.signKey, root.boxKey, secondary.signKey, secondary.boxKey])
    assert.ok(!JSON.stringify(transfer).includes(value))
  const copy = await readTransferText(await transferText(transfer))
  assert.equal(copy.sender, root.id)
  assert.equal(copy.device, secondary.device)
  await assert.rejects(unpack(JSON.stringify({ ...transfer, grant: third.grant })))
  const a = (await merge((await merge(net, copy.net)).next, c)).next
  const alt = (await merge((await merge(c, b)).next, net)).next
  assert.deepEqual(ids(a), ids(alt))
  assert.equal(a.forks.size, 0)
  assert.equal(a.heads.get(root.id), one.id)
  assert.equal(a.devices.get(secondary.grant).head, two.id)
  assert.equal(a.devices.get(third.grant).head, three.id)
  assert.equal((await send(a, secondary, post('Next'))).prev, two.id)
  assert.equal(canSign(a, root), true)
  assert.equal(canSign(a, secondary), true)
  assert.equal(ownsKeys(a, { ...secondary, box: root.box }), false)
  assert.equal(devicesFor(a, root.id).length, 2)
})
test('only an owner can grant, checkpoint and revoke device access or assert account control', async () => {
  const { net, root, peer, secondary, add } = await setup()
  const other = await identity()
  for (const body of [
    grantDevice(other.id, other.box),
    revokeDevice(net, secondary.grant),
    { type: 'profile', name: 'Other', box: root.box, bio: '' },
    { type: 'cut', to: peer.id, block: true },
  ]) {
    await assert.rejects(net.make(secondary, body))
    await assert.rejects(net.replay(await sign(secondary, secondary.grant, body)))
  }
  await assert.rejects(send(net, peer, revokeDevice(net, secondary.grant)))
  await assert.rejects(send(net, root, grantDevice(secondary.device, other.box)))
  await assert.rejects(send(net, root, grantDevice(other.id, secondary.box)))
  const child = { ...secondary, id: peer.id }
  await assert.rejects(net.ingest(await sign(child, child.grant, post('Other ID'))))
  await assert.rejects(
    net.replay(
      await sign({ ...secondary, signKey: other.signKey }, secondary.grant, post('wrong key')),
    ),
  )
  await assert.rejects(
    net.replay(
      await sign(
        { ...secondary, device: other.id, signKey: other.signKey },
        secondary.grant,
        post('wrong grant'),
      ),
    ),
  )
  await assert.rejects(answerRequest(secondary, challenge('https://example.org').request))
  const draft = await send(net, peer, post('Their post'))
  await assert.rejects(send(net, root, { ...revokeDevice(net, secondary.grant), keep: draft.id }))
  for (let i = 1; i < maxDevices; i++) await add()
  await assert.rejects(add())
  await send(net, root, revokeDevice(net, secondary.grant))
  await add()
})
test('revocation retains exactly a signed prefix independent of delivery order or sender clock', async () => {
  const { net, root, peer, secondary } = await setup()
  const first = await send(net, secondary, post('Before'))
  const revoker = net.copy()
  const later = await send(net, secondary, post('Offline'), first.time - 10000)
  await send(net, secondary, { type: 'remove', parent: first.id })
  await send(net, secondary, { type: 'meet', to: peer.id, epoch: [] })
  await send(net, peer, { type: 'meet', to: root.id, epoch: [] })
  assert.ok(net.canMessage(root.id, peer.id))
  await send(net, secondary, { type: 'report', to: peer.id, reason: 'Spam' })
  const body = revokeDevice(revoker, secondary.grant)
  assert.equal(body.keep, first.id)
  await send(revoker, root, body)
  const cutoff = (await merge(net, revoker)).next
  const alternate = (await merge(revoker, net)).next
  assert.deepEqual(ids(cutoff), ids(alternate))
  for (const after of [cutoff, alternate]) {
    assert.equal(after.reports.size, 0)
    assert.equal(after.canMessage(root.id, peer.id), false)
    assert.equal(after.devices.get(secondary.grant).state, 'revoked')
    assert.equal(canSign(after, secondary), false)
    assert.equal(after.removed.has(first.id), false)
    assert.equal(ownsKeys(after, secondary), true)
    assert.ok(ids(after).includes(first.id))
    assert.ok(!ids(after).includes(later.id))
    assert.ok(after.withdrawn.has(later.id))
    await assert.rejects(pack(after, secondary))
    await assert.rejects(after.make(secondary, post('New')))
    await assert.rejects(after.ingest(await net.make(secondary, post('Too late'))))
    const restored = await unpack(JSON.stringify(await pack(after, root)))
    assert.deepEqual(ids(restored.net), ids(after))
  }
})
test('two signed device branches freeze that grant alone, and a signed cutoff cannot activate invalid content', async () => {
  const { net, root, secondary, peer, add } = await setup()
  const sibling = await add()
  const others = net.copy()
  const first = await send(net, secondary, post('First'))
  const second = await send(others, secondary, post('Second'))
  const foreign = await send(net, peer, post('Other post'))
  await assert.rejects(
    net.replay(await sign(secondary, secondary.grant, { type: 'remove', parent: foreign.id })),
  )
  assert.ok(canSign(net, secondary))
  const conflict = (await merge(net, others)).next
  assert.equal(conflict.devices.get(secondary.grant).state, 'conflict')
  assert.equal(canSign(conflict, secondary), false)
  assert.ok(canSign(conflict, sibling) && canSign(conflict, root))
  assert.equal(conflict.forks.size, 0)
  assert.ok(!ids(conflict).includes(first.id) && !ids(conflict).includes(second.id))
  const after = await send(conflict, root, revokeDevice(conflict, secondary.grant))
  assert.equal(after.body.keep, secondary.grant)
  assert.equal(conflict.devices.get(secondary.grant).state, 'revoked')
  await send(conflict, sibling, post('Unaffected'))
})
test('conflicting votes and reports by separate active devices reduce to one deterministic choice', async () => {
  const { net, root, peer, secondary } = await setup()
  await send(net, root, { type: 'meet', to: peer.id, epoch: [] })
  await send(net, peer, { type: 'meet', to: root.id, epoch: [] })
  const target = await send(net, peer, post('Rate this'))
  const b = net.copy(),
    time = Date.now()
  await send(net, secondary, { type: 'vote', parent: target.id, value: 1 }, time)
  await send(b, root, { type: 'vote', parent: target.id, value: -1 }, time)
  await send(net, secondary, { type: 'report', to: peer.id, reason: 'Spam' }, time)
  await send(b, root, { type: 'report', to: peer.id, reason: 'Harassment' }, time + 1)
  const one = (await merge(net, b)).next,
    two = (await merge(b, net)).next
  assert.deepEqual(one.votes, two.votes)
  assert.deepEqual(one.reports, two.reports)
  assert.equal(one.reports.get(root.id + '/' + peer.id).reason, 'Harassment')
  await send(one, secondary, { type: 'report', to: peer.id, reason: null })
  assert.equal(one.reports.size, 0)
})

test('a grant and its signed history on either copy of a lost original never strand a healthy contact', async () => {
  const { net, root, peer, add } = await setup()
  await send(net, root, { type: 'meet', to: peer.id, epoch: [] })
  await send(net, peer, { type: 'meet', to: root.id, epoch: [] })
  const other = net.copy()
  const first = await send(other, root, post('One copy of the original'))
  const linked = await add()
  const item = await send(net, linked, post('Linked elsewhere'))
  const { prepareMail, validateMail } = await import('../protocol/mail.js')
  const mail = await send(
    net,
    peer,
    await prepareMail(net, peer, [root.id, peer.id], { mode: 'message', text: 'On the way' }),
  )
  const sent = await send(
    net,
    linked,
    await prepareMail(net, linked, [peer.id, root.id], { mode: 'message', text: 'See you soon' }),
  )
  const last = await send(net, peer, post('News from an unrelated stream'))
  for (const [a, b] of [
    [other, net],
    [net, other],
  ]) {
    const { next } = await merge(a, b)
    assert.deepEqual(next.forks.get(root.id), [first.id, linked.grant].sort())
    const expected = [...next.events.keys()].sort()
    const roundTrip = (await unpack(JSON.stringify(await pack(next, peer)))).net
    for (const view of [next, roundTrip]) {
      assert.deepEqual([...view.events.keys()].sort(), expected)
      assert.ok(!canSign(view, root) && !canSign(view, linked))
      assert.equal(view.canMessage(peer.id, root.id), false)
      assert.ok(!ids(view).includes(item.id) && !ids(view).includes(sent.id))
      assert.equal(view.heads.get(peer.id), last.id)
      assert.ok(ids(view).includes(last.id))
      assert.ok(view.events.has(mail.id))
      assert.throws(() => validateMail(view, mail, false))
      const signed = await net.make(linked, post('Offline'))
      await assert.rejects(view.ingest(signed))
      await assert.rejects(view.replay({ ...signed, grant: first.id }))
      const unrelated = await identity()
      await assert.rejects(
        view.replay(
          await sign(
            { ...unrelated, id: root.id, device: unrelated.id, grant: linked.grant },
            linked.grant,
            post('Another device'),
          ),
        ),
      )
    }
  }
})

test('a first delegated record and a primary successor can share a predecessor without being competing primary records', async () => {
  const { root, net, secondary, peer } = await setup()
  const other = net.copy()
  const link = await send(net, secondary, { type: 'meet', to: peer.id, epoch: [] })
  await send(net, peer, { type: 'meet', to: root.id, epoch: [] })
  const first = await send(net, root, { type: 'report', to: peer.id, reason: 'Spam' })
  const target = await send(net, peer, post('Neighborhood meal'))
  await send(net, secondary, { type: 'vote', parent: target.id, value: 1 })
  const second = await send(other, root, post('Independent history'))
  assert.equal(first.prev, link.prev)
  assert.ok(net.canMessage(root.id, peer.id))
  assert.equal(net.reports.size, 1)
  assert.equal(net.votes.size, 1)
  assert.equal(net.forks.size, 0)
  for (const [a, b] of [
    [other, net],
    [net, other],
  ]) {
    const { next } = await merge(a, b)
    assert.deepEqual(next.forks.get(root.id), [first.id, second.id].sort())
    assert.equal(next.votes.size, 0)
    assert.equal(next.reports.size, 0)
    assert.equal(next.checked.size, 0)
    assert.equal(next.edges.get(root.id).size, 0)
    assert.equal(next.canMessage(root.id, peer.id), false)
  }
})
