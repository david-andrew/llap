// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network, wireOf } from '../protocol/network.js'
import { identity, encode } from '../protocol/events.js'
import { audienceSlots } from '../protocol/audience.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
import {
  bonds,
  bondBook,
  offerBond,
  openBond,
  acceptBond,
  endBond,
  archiveCard,
} from '../protocol/bonds.js'
const family = { kind: 'relationship', fromRole: 'parent', toRole: 'daughter' }
const pet = {
  type: 'card',
  kind: 'pet',
  name: 'Pip',
  about: 'An orange cat with white toes.',
  role: 'Caregiver',
}
const membership = (card, role = 'Caregiver') => ({ kind: 'member', card, role })
async function setup() {
  const net = new Network()
  const [a, b, c, outsider] = await Promise.all([identity(), identity(), identity(), identity()])
  const send = async (p, body) => net.ingest(await net.make(p, await body))
  const app = (p, v) => send(p, bonds.event(v))
  for (const [i, p] of [a, b, c, outsider].entries())
    await send(p, { type: 'profile', name: 'Person ' + i, bio: '', box: p.box })
  const meet = async (p, q) => {
    for (const [from, to] of [
      [p, q],
      [q, p],
    ])
      await send(from, { type: 'meet', to: to.id, epoch: net.epoch(from.id, to.id) })
  }
  await meet(a, b)
  await meet(b, c)
  const link = async (from, to, terms) => send(from, offerBond(net, from, to.id, terms))
  const accept = async (p, o) => send(p, acceptBond(net, p, o.id))
  const device = async (p) => {
    const key = await identity()
    const grant = await send(p, grantDevice(key.id, key.box))
    return { ...key, id: p.id, device: key.id, grant: grant.id }
  }
  const read = (p = a) => bondBook(net, p.id)
  return { net, a, b, c, outsider, send, app, meet, link, accept, device, read }
}
test('asymmetric roles stay encrypted during review, then become verifiable by another connected person', async () => {
  const { net, a, b, c, outsider, link, accept, read } = await setup()
  const start = net.copy()
  const o = await link(a, b, family)
  const raw = JSON.stringify(o)
  for (const term of ['parent', 'daughter', 'relationship']) assert.ok(!raw.includes(term))
  assert.deepEqual(await openBond(net, a, o.id), family)
  assert.deepEqual(await openBond(net, b, o.id), family)
  await assert.rejects(openBond(net, c, o.id))
  await assert.rejects(accept(a, o))
  await assert.rejects(accept(c, o))
  await assert.rejects(link(a, outsider, family))
  await assert.rejects(link(a, a, family))
  for (const who of [a, b, c, outsider]) {
    const book = await read(who)
    assert.equal(book.relationships.size, 0)
    assert.equal(book.pending.size, [a, b].includes(who) ? 1 : 0)
  }
  const yes = await accept(b, o)
  assert.deepEqual((await read(c)).relationships.get(o.id), {
    id: o.id,
    from: a.id,
    to: b.id,
    ...family,
  })
  assert.equal((await read(outsider)).relationships.size, 0)
  assert.equal((await read(b)).pending.size, 0)
  await assert.rejects(accept(b, o))
  await start.ingest(wireOf(yes))
  assert.equal((await bondBook(start, c.id)).relationships.size, 0)
  await start.ingest(wireOf(o))
  assert.deepEqual(await bondBook(start, c.id), await read(c))
})
test('the same two pets appear for both people without acquiring accounts, paths or message keys', async () => {
  const { net, a, b, c, app, link, read, accept, send } = await setup()
  const first = await app(a, pet),
    second = await app(a, { ...pet, name: 'Dot' })
  const before = net.copy()
  const one = await link(a, b, membership(first.id)),
    two = await link(a, b, membership(second.id))
  assert.equal((await read(b)).cards.get(one.id), undefined)
  assert.equal((await read(b)).cards.get(first.id).people.size, 1)
  await accept(b, one)
  await accept(b, two)
  for (const who of [a, b, c]) {
    const book = await read(who)
    assert.equal(book.cards.size, 2)
    for (const card of book.cards.values()) {
      assert.deepEqual([...card.people.keys()], [a.id, b.id])
      assert.ok(!net.people.has(card.id))
      assert.ok(!net.canMessage(card.id, a.id))
      assert.ok(!net.edges.has(card.id))
    }
  }
  assert.deepEqual(net.people, before.people)
  assert.deepEqual(net.edges, before.edges)
  assert.deepEqual(audienceSlots(net, [a.id, b.id]), audienceSlots(before, [a.id, b.id]))
  assert.throws(() => archiveCard(net, b, first.id))
  await app(b, { type: 'archive', card: first.id })
  assert.equal((await read()).cards.size, 2)
  await send(b, endBond(net, b, one.id))
  assert.equal((await read()).cards.get(first.id).people.size, 1)
  assert.equal((await read()).cards.get(second.id).people.size, 2)
  await send(a, archiveCard(net, a, second.id))
  assert.equal((await read()).cards.size, 1)
  await assert.rejects(link(a, c, membership(second.id)))
})
test('outsiders cannot assign roles, forge changes to the invitation, cancel or reuse a disclosed acceptance', async () => {
  const { net, a, b, c, app, link, accept, send, read } = await setup()
  const card = await app(a, pet)
  await assert.rejects(link(b, c, membership(card.id)))
  const one = await link(a, b, family)
  const yes = await accept(b, one)
  const terms = JSON.parse(yes.body.data)
  const two = await link(a, b, family)
  const changed = { ...terms, offer: two.id }
  await app(c, changed)
  await app(b, changed)
  await app(b, { ...changed, bond: { ...family, fromRole: 'cousin' } })
  await app(c, { type: 'end', offer: one.id })
  assert.equal((await read()).relationships.size, 1)
  assert.equal((await read()).pending.size, 1)
  const altered = JSON.parse(one.body.data)
  altered.box.cipher = encode(new Uint8Array(528))
  const bad = await app(a, altered)
  await assert.rejects(openBond(net, b, bad.id))
  await assert.rejects(accept(b, bad))
  assert.throws(() => endBond(net, c, one.id))
  await send(a, endBond(net, a, one.id))
  assert.equal((await read()).relationships.size, 0)
  await app(b, terms)
  assert.equal((await read()).relationships.size, 0)
  const stale = await acceptBond(net, b, two.id)
  await send(a, endBond(net, a, two.id))
  await send(b, stale)
  assert.equal((await read()).relationships.size, 0)
})
test('card membership is opt-in, removable and hidden outside the viewer network', async () => {
  const { net, a, b, c, outsider, link, accept, app, read, send } = await setup()
  const group = await app(a, {
    ...pet,
    kind: 'community',
    name: 'Thursday walks',
    role: 'Organizer',
  })
  const one = await link(a, b, membership(group.id, 'Member'))
  const two = await link(a, c, membership(group.id, 'Walk leader'))
  await accept(b, one)
  await accept(c, two)
  assert.equal((await read(outsider)).cards.size, 0)
  assert.equal((await read(c)).cards.get(group.id).people.get(c.id).role, 'Walk leader')
  assert.equal(net.edges.get(a.id).has(c.id), false)
  await send(b, { type: 'cut', to: c.id, block: true })
  assert.deepEqual([...(await read()).cards.get(group.id).people.keys()], [a.id, b.id])
  assert.equal((await read(c)).cards.size, 0)
  assert.deepEqual((await read(c)).inactive, new Set([two.id]))
  await send(c, endBond(net, c, two.id))
  assert.equal((await read(c)).inactive.size, 0)
  await send(a, endBond(net, a, one.id))
  assert.equal((await read()).cards.get(group.id).people.size, 1)
})
test('cutting and meeting again preserves neither a pending invitation nor a published family relationship', async () => {
  const { net, a, b, send, link, accept, read, meet } = await setup()
  const one = await link(a, b, family)
  await accept(b, one)
  const two = await link(a, b, family)
  await send(a, { type: 'cut', to: b.id, block: false })
  await meet(a, b)
  assert.equal((await read()).relationships.size, 0)
  assert.equal((await read()).pending.size, 0)
  await assert.rejects(accept(b, two))
  const again = await link(a, b, family)
  await accept(b, again)
  assert.equal((await read()).relationships.size, 1)
})
test('bind proposals to reviewed devices, handle a newly paired key and honor the retained signing prefix', async () => {
  const { net, a, b, link, device, send, read, accept } = await setup()
  const expected = audienceSlots(net, [a.id, b.id])
  const old = await link(a, b, family)
  const phone = await device(b)
  await assert.rejects(offerBond(net, a, b.id, family, expected), /device list changed/)
  await assert.rejects(openBond(net, phone, old.id), /device you had/)
  const next = await link(a, b, family)
  assert.deepEqual(await openBond(net, phone, next.id), family)
  const cutoff = revokeDevice(net, phone.grant)
  await accept(phone, next)
  assert.equal((await read()).relationships.size, 1)
  await send(b, cutoff)
  assert.equal((await read()).relationships.size, 0)
  await assert.rejects(accept(phone, next))
  await accept(b, next)
  assert.equal((await read()).relationships.size, 1)
})
test('closed, bounded, plain text invites use the same size for memberships and personal roles', async () => {
  const { net, a, b, app, link, read, send } = await setup()
  for (const v of [
    { ...pet, script: 'x' },
    { ...pet, kind: 'person' },
    { ...pet, name: ' a' },
    { ...pet, role: '\u202ehello' },
    { ...pet, about: '\n' },
    { ...pet, role: 'x'.repeat(41) },
  ])
    assert.throws(() => bonds.event(v))
  for (const v of [
    { ...family, toRole: '' },
    { ...family, fromRole: 'a\nb' },
    { ...family, more: 1 },
  ])
    await assert.rejects(offerBond(net, a, b.id, v))
  const card = await app(a, pet)
  const one = await link(a, b, membership(card.id))
  const two = await link(a, b, { ...family, fromRole: '家'.repeat(40), toRole: '家'.repeat(40) })
  assert.equal(one.body.data.length, two.body.data.length)
  await send(a, { type: 'app', namespace: bonds.namespace, data: '{"type":"card","type":"offer"}' })
  await send(a, { type: 'app', namespace: bonds.namespace, data: '{}' })
  assert.equal((await read()).cards.size, 1)
  assert.equal((await read()).pending.size, 2)
})

test('an acceptance must match both exact roles, both signers and the original commitment', async () => {
  const { net, a, b, c, send, link, read, app } = await setup()
  const one = await link(a, b, family)
  const accept = await acceptBond(net, b, one.id)
  const v = JSON.parse(accept.data)
  await app(b, { ...v, bond: { ...family, fromRole: 'sibling' } })
  await app(b, { ...v, bond: { ...family, toRole: 'cousin' } })
  await app(c, v)
  assert.equal((await read(c)).relationships.size, 0)
  const copied = await app(c, JSON.parse(one.body.data))
  await app(b, { ...v, offer: copied.id })
  assert.equal((await read(c)).relationships.size, 0)
  await send(b, accept)
  assert.equal((await read(c)).relationships.size, 1)
})
test('full device rosters and a prior cut still fit in a single ordinary app record', async () => {
  const { net, a, b, send, link, device, meet, read } = await setup()
  await send(a, { type: 'cut', to: b.id, block: false })
  await send(b, { type: 'cut', to: a.id, block: false })
  await meet(a, b)
  let reader
  for (let i = 0; i < 8; i++) {
    await device(a)
    reader = await device(b)
  }
  const o = await link(a, b, family)
  assert.ok(o.body.data.length <= 4096)
  assert.equal(JSON.parse(o.body.data).box.keys.length, 18)
  assert.deepEqual(await openBond(net, reader, o.id), family)
  await send(reader, acceptBond(net, reader, o.id))
  assert.equal((await read()).relationships.size, 1)
})
