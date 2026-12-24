// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network, wireOf } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
import {
  previewShare,
  checkShare,
  shares,
  shareNamespace,
  partNamespace,
  prepareShare,
  retireShare,
  openShare,
  canReadShare,
  shareKeyForSync,
} from '../protocol/sharing.js'

const app = 'example.notes.v1'
const value = { note: 'Keep the window open for Marigold' }
async function setup() {
  const net = new Network()
  const people = await Promise.all(Array.from({ length: 6 }, () => identity()))
  const send = async (me, body) => net.ingest(await net.make(me, body), true)
  const meet = async (a, b) => {
    for (const [p, q] of [
      [a, b],
      [b, a],
    ])
      await send(p, { type: 'meet', to: q.id, epoch: net.epoch(p.id, q.id) })
  }
  const device = async (p) => {
    const k = await identity()
    const grant = await send(p, grantDevice(k.id, k.box))
    return { ...k, id: p.id, device: k.id, grant: grant.id }
  }
  for (const [i, p] of people.entries()) {
    await send(p, { type: 'profile', name: 'Reader ' + i, bio: '', box: p.box })
    if (i > 0 && i < 5) await meet(people[i - 1], p)
  }
  const write = async (p, rule, content = value, prior) => {
    const records = await prepareShare(net, p, app, content, previewShare(net, p.id, rule), prior)
    let event
    for (const body of records) event = await send(p, body)
    return shares(net, app).find((e) => e.id === event.id)
  }
  return { net, people, send, meet, device, write }
}

test('radius is measured from the author at signing, with no access by following or linking later', async () => {
  const { net, people, write, meet } = await setup()
  const [a, b, c, d, e, f] = people
  for (const [rule, who] of [
    ['self', [a]],
    ['direct', [a, b]],
    ['two', [a, b, c]],
    ['three', [a, b, c, d]],
    ['network', [a, b, c, d, e]],
    [[c.id, e.id].sort(), [a, c, e]],
  ]) {
    const item = await write(a, rule)
    for (const p of people) {
      if (who.includes(p))
        assert.deepEqual(await openShare(net, p, item), {
          rule,
          value,
          members: who.map((p) => p.id).sort(),
        })
      else await assert.rejects(openShare(net, p, item))
    }
  }
  assert.equal(shares(net, 'example.other.v1').length, 0)
  assert.ok(!JSON.stringify([...net.events.values()]).includes(value.note))
  await meet(f, a)
  for (const item of shares(net, app)) assert.equal(canReadShare(net, f, item), false)
  assert.throws(() => previewShare(net, a.id, 'public'))
  for (const rule of [[], [a.id], [c.id, c.id], ['missing']])
    assert.throws(() => previewShare(net, a.id, rule))
})

test('check the full selection again when membership, reachability or a receiving device changes', async () => {
  const {
    net,
    people: [a, b, c, , , f],
    meet,
    send,
    device,
    write,
  } = await setup()
  assert.throws(() => previewShare(net, a.id, [f.id]), /message/)
  const before = previewShare(net, a.id, 'network')
  await meet(a, f)
  await assert.rejects(prepareShare(net, a, app, value, before), /changed/)
  const group = previewShare(net, a.id, 'two')
  const phone = await device(b)
  assert.throws(() => checkShare(net, a.id, group), /changed/)
  const after = previewShare(net, a.id, 'two')
  const item = await write(a, 'two')
  assert.deepEqual((await openShare(net, phone, item)).value, value)
  await send(b, revokeDevice(net, phone.grant))
  assert.throws(() => checkShare(net, a.id, after), /changed/)
  await assert.rejects(openShare(net, phone, item))
  const exact = previewShare(net, a.id, [c.id])
  await send(c, { type: 'cut', to: a.id, block: true })
  assert.throws(() => checkShare(net, a.id, exact))
  await assert.rejects(openShare(net, c, item))
  assert.equal(
    (await write(a, 'network')).box.keys.some((k) => k.slot === phone.grant || k.slot === c.id),
    false,
  )
})

test('a new device needs the retained key for this specific earlier item', async () => {
  const {
    net,
    people: [a, b, c],
    device,
    write,
  } = await setup()
  const author = await device(a)
  const item = await write(author, 'direct')
  const phone = await device(b)
  await assert.rejects(openShare(net, phone, item))
  const key = await shareKeyForSync(net, b, item)
  assert.deepEqual((await openShare(net, phone, item, key)).value, value)
  await assert.rejects(openShare(net, c, item, key))
  await assert.rejects(openShare(net, phone, await write(a, 'direct'), key))
  const mine = await write(author, 'self')
  assert.deepEqual((await openShare(net, a, mine)).value, value)
  await assert.rejects(shareKeyForSync(net, b, mine))
})

test('a large item works on unchanged relays, with no published item until the last signature', async () => {
  const {
    net,
    people: [a, b, c],
    send,
  } = await setup()
  const photo = { caption: value.note, jpeg: 'x'.repeat(420000) }
  const other = net.copy()
  const records = await prepareShare(net, a, app, photo, previewShare(net, a.id, 'direct'))
  assert.ok(records.length > 100)
  assert.ok(records.every((r) => r.data.length <= 4096 && !r.data.includes(value.note)))
  const end = records.pop()
  assert.equal(end.namespace, shareNamespace)
  for (const r of records) {
    assert.equal(r.namespace, partNamespace)
    await other.ingest(wireOf(await send(a, r)))
  }
  assert.equal(shares(net, app).length, 0)
  await other.ingest(wireOf(await send(a, end)))
  assert.deepEqual((await openShare(other, b, shares(other, app)[0])).value, photo)
  await assert.rejects(openShare(net, c, shares(net, app)[0]))
  await send(c, end)
  assert.equal(shares(net, app).length, 1)
  await assert.rejects(
    prepareShare(net, a, app, { text: 'x'.repeat(500000) }, previewShare(net, a.id, 'self')),
  )
})

test('changing the audience supersedes the old copy even for excluded readers, without recalling offline copies', async () => {
  const {
    net,
    people: [a, b, c],
    write,
    send,
  } = await setup()
  const first = await write(a, 'direct')
  const old = net.copy()
  const second = await write(a, [c.id], { note: 'New entry' }, first)
  assert.equal(first.item, second.item)
  assert.notEqual(first.box.ephemeral, second.box.ephemeral)
  assert.deepEqual(shares(net, app), [second])
  await assert.rejects(openShare(net, b, first))
  await assert.rejects(openShare(net, b, second))
  assert.deepEqual((await openShare(old, b, first)).value, value)
  assert.equal((await openShare(net, c, second)).value.note, 'New entry')
  assert.throws(() => retireShare(net, b, second))
  assert.throws(() => retireShare(net, a, first))
  await assert.rejects(write(a, 'self', value, first))
  await send(a, retireShare(net, a, second))
  assert.equal(shares(net, app).length, 0)
  await assert.rejects(openShare(net, c, second))
})

test('replicas agree on concurrent versions and a simultaneous withdrawal wins', async () => {
  const {
    net,
    people: [a],
    write,
    device,
  } = await setup()
  const phone = await device(a)
  const prior = await write(a, 'network')
  const phoneUpdate = await prepareShare(
    net,
    phone,
    app,
    value,
    previewShare(net, a.id, 'self'),
    prior,
  )
  const remove = await net.make(a, retireShare(net, a, prior))
  const update = await net.make(phone, phoneUpdate[0])
  for (const pair of [
    [update, remove],
    [remove, update],
  ]) {
    const other = net.copy()
    for (const w of pair) await other.ingest(w)
    assert.equal(shares(other, app).length, 0)
  }
})
