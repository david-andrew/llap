// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network } from '../protocol/network.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
import { merge } from '../protocol/transfer.js'
import { identity } from '../protocol/events.js'
import { signed } from '../protocol/statement.js'
import {
  publishAuthor,
  readAuthor,
  authorText,
  verifyAuthor,
  updateAuthor,
  maxAuthorBytes,
} from '../protocol/author.js'

async function setup() {
  const net = new Network(),
    a = await identity(),
    b = await identity()
  const add = async (who, body) => net.ingest(await net.make(who, body))
  for (const [who, name] of [
    [a, 'Kai'],
    [b, 'Neighbor'],
  ])
    await add(who, { type: 'profile', box: who.box, name, bio: 'My notes' })
  for (const [x, y] of [
    [a, b],
    [b, a],
  ])
    await add(x, { type: 'meet', to: y.id, epoch: net.epoch(x.id, y.id) })
  const note = (text) => ({ type: 'post', text, topic: 'plants', place: 'Here' })
  const secret = await add(a, note('omitted'))
  const neighbor = await add(b, note('their news'))
  const chosen = await add(a, note('Morning, 世界!'))
  const reply = await add(a, { type: 'reply', parent: neighbor.id, text: 'comment' })
  return { net, a, b, add, secret, chosen, neighbor, reply }
}
test('a writer can omit a bio from a signed edition without editing their profile', async () => {
  const { net, a, chosen } = await setup()
  const page = await publishAuthor(net, a, [chosen.id], undefined, { includeBio: false })
  assert.equal((await verifyAuthor(page)).profile.bio, '')
  assert.equal(JSON.stringify(page).includes('My notes'), false)
  assert.equal(net.people.get(a.id).bio, 'My notes')
})
test('a signed publication carries only the chosen posts and cannot enter the graph', async () => {
  const { net, a, b, chosen, secret, neighbor } = await setup()
  const page = await publishAuthor(net, a, [chosen.id])
  assert.deepEqual(page.profile, { kind: 'person', name: 'Kai', bio: 'My notes' })
  const raw = JSON.stringify(page)
  for (const absent of [
    a.signKey,
    a.box,
    b.id,
    b.box,
    secret.id,
    neighbor.id,
    'Neighbor',
    'omitted',
    'comment',
    'prev',
  ])
    assert.ok(!raw.includes(absent))
  const portable = await authorText(page)
  assert.ok(portable.length < 1600)
  for (const copy of [await readAuthor(raw), await readAuthor(portable, a.id)]) {
    assert.deepEqual(copy, page)
    assert.ok(Object.isFrozen(copy.posts[0].body))
    assert.notEqual(copy.posts[0].id, chosen.id)
    assert.equal(copy.posts[0].source, chosen.id)
    assert.deepEqual(copy.posts[0].body, chosen.body)
    await assert.rejects(net.ingest(copy))
  }
  assert.equal(net.people.size, 2)
})
test('the publisher refuses duplicate, unrelated, removed, reply and delegated selections', async () => {
  const { net, a, b, add, chosen, neighbor, reply } = await setup()
  for (const list of [
    [neighbor.id],
    [chosen.id, chosen.id],
    [reply.id],
    [b.id],
    Array(21).fill(chosen.id),
  ])
    await assert.rejects(publishAuthor(net, a, list))
  await assert.rejects(publishAuthor(net, { ...a, device: b.id }, [chosen.id]))
  await add(a, { type: 'remove', parent: chosen.id })
  await assert.rejects(publishAuthor(net, a, [chosen.id]))
  assert.deepEqual((await publishAuthor(net, a, [])).posts, [])
})
test('a writer can include authorized device work and must omit a withdrawn branch', async () => {
  const { net, a, add, chosen } = await setup()
  const phone = await identity()
  const grant = await add(a, grantDevice(phone.id, phone.box))
  const device = { ...phone, id: a.id, device: phone.id, grant: grant.id }
  const kept = await add(device, chosen.body)
  const offline = net.copy()
  const late = await offline.ingest(await offline.make(device, chosen.body))
  await add(a, revokeDevice(net, grant.id))
  const { next } = await merge(net, offline)
  assert.equal(next.withdrawn.has(late.id), true)
  assert.equal((await publishAuthor(next, a, [kept.id])).posts[0].source, kept.id)
  await assert.rejects(publishAuthor(next, a, [late.id]), /current posts/)
})

test('an edition pins its writer, resists rollback and can replace or retire earlier posts', async () => {
  const { net, a, b, chosen } = await setup()
  const page = await publishAuthor(net, a, [chosen.id])
  const next = await publishAuthor(net, a, [chosen.id], page.issued + 1)
  assert.strictEqual(await updateAuthor(page, structuredClone(page)), page)
  assert.deepEqual(await updateAuthor(page, next), next)
  assert.equal(page.posts[0].id, next.posts[0].id)
  await assert.rejects(updateAuthor(next, page), /newer/)
  await assert.rejects(updateAuthor(page, await publishAuthor(net, b, [])), /different writer/)
  await assert.rejects(
    updateAuthor(page, await publishAuthor(net, a, [], page.issued)),
    /same date/,
  )
  assert.deepEqual(
    (await updateAuthor(next, await publishAuthor(net, a, [], next.issued + 1))).posts,
    [],
  )
})
test('detached signatures and closed shapes cover the author, body, date and derived post ID', async () => {
  const { net, a, b, chosen } = await setup()
  const page = await publishAuthor(net, a, [chosen.id])
  const { sig, ...data } = page
  await assert.rejects(verifyAuthor({ ...page, author: b.id }))
  await assert.rejects(verifyAuthor({ ...page, posts: [] }))
  await assert.rejects(readAuthor(JSON.stringify(page).replace('Kai', 'Kia')))
  const item = page.posts[0]
  for (const change of [
    { profile: { ...page.profile, kind: 'organization' } },
    { issued: Date.now() + 180000 },
    { contacts: [b.id] },
    { posts: [item, item] },
    { posts: [{ ...item, id: chosen.id }] },
    { posts: [{ ...item, body: { ...item.body, text: 'new' } }] },
    { posts: [{ ...item, body: { type: 'meet', to: b.id, epoch: [] } }] },
  ])
    await assert.rejects(verifyAuthor(await signed('author', a, { ...data, ...change })))
  await assert.rejects(readAuthor(' '.repeat(maxAuthorBytes + 1)))
  await assert.rejects(
    readAuthor(JSON.stringify(page).replace('"format":', '"format":"","format":')),
    /Duplicate/,
  )
})
