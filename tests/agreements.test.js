// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { grantDevice } from '../protocol/devices.js'
import { bonds, bondBook, acceptBond } from '../protocol/bonds.js'
import { previewShare } from '../protocol/sharing.js'
import {
  proposeAgreement,
  acceptAgreement,
  endAgreement,
  readAgreements,
  includeAgreements,
} from '../protocol/agreements.js'

const family = { kind: 'relationship', fromRole: 'Stepfather', toRole: 'Stepdaughter' }
async function setup() {
  const net = new Network()
  const [a, b, c, d] = await Promise.all(Array.from({ length: 4 }, () => identity()))
  async function send(p, body) {
    let event
    for (const v of Array.isArray(body) ? body : [body])
      event = await net.ingest(await net.make(p, v), true)
    return event
  }
  for (const p of [a, b, c, d]) {
    await send(p, { type: 'profile', name: 'Person', bio: '', box: p.box })
    if (p === a) continue
    await send(a, { type: 'meet', to: p.id, epoch: [] })
    await send(p, { type: 'meet', to: a.id, epoch: [] })
  }
  const offer = async (terms = family, others = [b.id, c.id].sort()) =>
    send(a, await proposeAgreement(net, a, b.id, terms, previewShare(net, a.id, others)))
  const read = async (p) =>
    includeAgreements(await bondBook(net, p.id), await readAgreements(net, p))
  return { net, a, b, c, d, send, offer, read }
}

test('restricted relationships need both signatures and the exact people before a third reader can see them', async () => {
  const { net, a, b, c, d, send, offer, read } = await setup()
  const o = await offer()
  assert.equal((await read(a)).pending.size, 1)
  assert.deepEqual((await read(b)).pending.get(o.id).bond, family)
  assert.equal((await read(c)).pending.size, 0)
  assert.equal((await read(c)).relationships.size, 0)
  await assert.rejects(acceptAgreement(net, c, o.id))
  await assert.rejects(acceptBond(net, b, o.id))
  await send(b, await acceptAgreement(net, b, o.id))
  await assert.rejects(acceptAgreement(net, b, o.id))
  for (const p of [a, b, c]) {
    const book = await read(p)
    assert.equal(book.pending.size, 0)
    assert.equal(book.relationships.get(o.id).toRole, family.toRole)
  }
  assert.equal((await read(d)).relationships.size, 0)
  assert.doesNotMatch(JSON.stringify([...net.events.values()]), /Stepfather|Stepdaughter/)
  assert.throws(() => endAgreement(net, c, o.id))
  await send(a, endAgreement(net, a, o.id))
  for (const p of [a, b, c]) assert.equal((await read(p)).relationships.size, 0)
})

test('membership stays with the card its creator approved, and either party can withdraw', async () => {
  const { net, a, b, c, send, offer, read } = await setup()
  const card = await send(
    a,
    bonds.event({ type: 'card', kind: 'pet', name: 'Bird', role: 'Caregiver', about: '' }),
  )
  const o = await offer({ kind: 'member', role: 'Bird sitter', card: card.id }, [b.id])
  await send(b, await acceptAgreement(net, b, o.id))
  assert.equal((await read(a)).cards.get(card.id).people.get(b.id).role, 'Bird sitter')
  assert.equal((await read(b)).cards.get(card.id).people.size, 2)
  assert.equal((await read(c)).cards.get(card.id).people.size, 1)
  await send(b, endAgreement(net, b, o.id))
  assert.equal((await read(a)).cards.get(card.id).people.size, 1)
})

test('changed devices and link epochs require a new invitation', async () => {
  const { net, a, b, c, send, offer, read } = await setup()
  await assert.rejects(offer(family, [c.id]), /Include/)
  const o = await offer()
  const extra = await identity()
  await send(c, grantDevice(extra.id, extra.box))
  await assert.rejects(acceptAgreement(net, b, o.id), /changed/)
  await send(a, { type: 'cut', to: b.id, block: true })
  assert.equal((await read(a)).inactive.has(o.id), true)
  await assert.rejects(acceptAgreement(net, b, o.id))
  await send(b, endAgreement(net, b, o.id))
  assert.equal((await read(a)).inactive.size, 0)
})
