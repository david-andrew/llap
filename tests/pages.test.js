// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { service } from './service.js'
import { Network, sync, wireOf } from '../protocol/network.js'
import { openMail, prepareMail } from '../protocol/mail.js'
import { StoredHistoryError } from '../protocol/relay-pages.js'

test('bounded pages share only complete prefixes and tail reads see later commits', async (t) => {
  const s = await service(t)
  const { me, access } = await s.fresh()
  const get = async (after) => {
    const response = await access.request(s.base + '/v1/events?after=' + after)
    assert.equal(response.status, 200)
    return response.json()
  }
  const first = await get(0)
  assert.equal(first.more, false)
  const large = {
    type: 'post',
    text: 'Where are we? 🌅 \n "Day 1"',
    topic: 'A walk',
    place: 'München',
    image: 'data:image/jpeg;base64,' + 'A'.repeat(350000),
    alt: 'Dawn',
  }
  for (let i = 1; i <= 5; i++) {
    const saved = await s.publish(access, me, { ...large, topic: 'Part ' + i })
    assert.equal(saved.status, 200)
  }
  const head = await get(0)
  assert.equal(head.more, true)
  assert.deepEqual(head.events, first.events)
  const second = await get(1)
  assert.equal(second.next, 2)
  assert.equal(second.events[0].body.text, large.text)
  assert.equal(second.events[0].body.alt, large.alt)
  assert.equal(second.previous, head.tip)
  assert.deepEqual(await get(1), second)
  assert.equal(s.r.stats().pageHits, 1)
  // No cached response is public or carries another user's headers.
  assert.equal((await fetch(s.base + '/v1/events?after=1')).status, 401)
  const viewer = new Network()
  assert.equal(await sync(viewer, s.base, 0, undefined, { request: access.request }), 6)
  assert.equal(viewer.tip, s.r.net.tip)
  const empty = await get(6)
  assert.equal(empty.previous, empty.tip)
  assert.equal(empty.more, false)
  assert.equal(s.r.stats().pageCacheBytes <= 1024 * 1024, true)
  assert.equal(
    (await s.publish(access, me, { type: 'post', text: 'Another!', topic: '', place: '' })).status,
    200,
  )
  const last = await get(6)
  assert.equal(last.next, 7)
  assert.equal(last.events[0].body.text, 'Another!')
  assert.equal(last.more, false)
  assert.equal(last.tip, s.r.net.tip)
})

test('a private relay can open an immutable sealed record on demand and notices a damaged row', async (t) => {
  const s = await service(t)
  const a = await s.fresh(),
    b = await s.fresh()
  for (const [from, to] of [
    [a, b],
    [b, a],
  ]) {
    const result = await s.publish(from.access, from.me, { type: 'meet', to: to.me.id, epoch: [] })
    assert.equal(result.status, 200)
  }
  const note = { mode: 'message', text: 'Let’s meet by the lake.' }
  const message = await prepareMail(s.r.net, a.me, [a.me.id, b.me.id], note)
  const sent = await s.publish(a.access, a.me, message)
  const { id } = await sent.json()
  const event = s.r.net.events.get(id)
  const wire = wireOf(event)
  assert.deepEqual(wire.body, message)
  for (const e of [
    event,
    event.body,
    event.body.members,
    event.body.box,
    event.body.box.keys,
    ...event.body.box.keys,
  ])
    assert.ok(Object.isFrozen(e))
  assert.deepEqual(await openMail(s.r.net, b.me, event), note)
  await s.restart()
  const reloaded = s.r.net.events.get(id)
  assert.deepEqual(wireOf(reloaded), wire)
  assert.deepEqual(await openMail(s.r.net, b.me, reloaded), note)
  const db = new DatabaseSync(s.file)
  t.after(() => db.close())
  db.prepare("UPDATE log SET wire = '{}' WHERE id=?").run(id)
  assert.throws(() => reloaded.body.box, StoredHistoryError)
  const response = await b.access.request(s.base + '/v1/events?after=4')
  assert.equal(response.status, 503)
  assert.equal((await response.json()).events, undefined)
  assert.equal(s.r.net.events.size, 5)
})
