// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network, windowMs, wireOf } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { linkStatus, pendingLinks, withdrawConfirmation, confirmations } from '../protocol/links.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'

const now = 1700000000000
async function setup() {
  const net = new Network()
  const [a, b, c] = await Promise.all([identity(), identity(), identity()])
  const send = async (actor, body, time = now) => net.ingest(await net.make(actor, body, time))
  for (const [actor, name] of [
    [a, 'Avery'],
    [b, 'Blair'],
    [c, 'Casey'],
  ])
    await send(actor, { type: 'profile', name, bio: '', box: actor.box })
  const meet = (actor, to, time) =>
    send(actor, { type: 'meet', to: to.id, epoch: net.epoch(actor.id, to.id) }, time)
  return { a, b, c, net, meet, send }
}
const clock = (t, time) => {
  const original = Date.now
  t.after(() => {
    Date.now = original
  })
  Date.now = () => time
}

test('a first confirmation can be withdrawn only while the same half is current', async (t) => {
  clock(t, now)
  const { net, a, b, c, meet, send } = await setup()
  const first = await meet(a, b)
  const different = await meet(c, a, now - 5000)
  const rows = pendingLinks(net, a.id)
  assert.deepEqual(
    rows.map((r) => r.peer),
    [c.id, b.id],
  )
  assert.equal(rows[0].theirs, different.id)
  assert.equal(rows[1].mine, first.id)
  assert.equal(rows[0].expires, now - 5000 + windowMs)
  assert.equal(net.canMessage(a.id, b.id), false)
  assert.throws(() => withdrawConfirmation(net, a, c.id, different.id))
  assert.throws(() => withdrawConfirmation(net, a, b.id, different.id))
  const delayed = await net.make(b, { type: 'meet', to: a.id, epoch: [] }, now)
  const cut = await send(a, withdrawConfirmation(net, a, b.id, first.id))
  assert.equal(pendingLinks(net, a.id).length, 1)
  const stale = await net.replay(delayed)
  assert.ok(net.archived.has(stale.id))
  assert.equal(linkStatus(net, b.id, a.id).direct, false)
  assert.deepEqual(net.epoch(a.id, b.id), [cut.id])
  await meet(a, b, now + 30)
  await meet(b, a, now + 40)
  const done = linkStatus(net, b.id, a.id)
  assert.ok(done.direct)
  assert.equal(done.match.time, now + 40)
  assert.equal(done.expires, null)
  assert.ok(net.canMessage(a.id, b.id))
})

test('a completed pair cannot be cancelled by a delayed action or a partial check-in', async (t) => {
  clock(t, now)
  const { net, a, b, meet } = await setup()
  const first = await meet(a, b)
  const second = await meet(b, a, now + 1)
  assert.throws(() => withdrawConfirmation(net, a, b.id, first.id))
  const refresh = await meet(a, b, now + 2)
  const half = linkStatus(net, a.id, b.id)
  assert.ok(half.direct)
  assert.equal(half.mine, refresh.id)
  assert.equal(half.match.mine, first.id)
  assert.equal(half.match.theirs, second.id)
  assert.throws(() => withdrawConfirmation(net, a, b.id, refresh.id))
  assert.deepEqual(pendingLinks(net, a.id, refresh.time + windowMs), [])
  assert.equal(linkStatus(net, a.id, b.id, refresh.time + windowMs).match.time, now + 1)
  const live = await meet(b, a, now + 3)
  assert.equal(linkStatus(net, a.id, b.id).match.theirs, live.id)
  assert.deepEqual(pendingLinks(net, b.id), [])
  assert.ok(net.renewed.has(a.id + '/' + b.id))
})

test('expiry uses the strict ten-minute boundary and distinguishes delayed signed history', async (t) => {
  clock(t, now)
  const { net, a, b, meet } = await setup()
  const wire = await net.make(a, { type: 'meet', to: b.id, epoch: [] }, now - windowMs)
  await assert.rejects(net.ingest(wire, true), /clock/)
  await net.replay(wire)
  assert.equal(net.pending(a.id, b.id), false)
  assert.equal(linkStatus(net, a.id, b.id).mine, null)
  assert.equal(pendingLinks(net, b.id, now - 1).length, 1)
  const delayed = await meet(b, a, now - 1)
  assert.ok(linkStatus(net, b.id, a.id).direct)
  assert.equal(net.checked.get(a.id + '/' + b.id), delayed.time)
})

test('blocks, unavailable profiles and withdrawn secondary confirmations give no pending action', async (t) => {
  clock(t, now)
  const { net, a, b, c, meet, send } = await setup()
  const spare = await identity()
  const grant = await send(a, grantDevice(spare.id, spare.box))
  const secondary = { ...spare, id: a.id, device: spare.id, grant: grant.id }
  const offline = net.copy()
  const first = await meet(secondary, b)
  assert.throws(() => withdrawConfirmation(net, secondary, b.id, first.id), /original/)
  await net.replay(
    wireOf(await offline.ingest(await offline.make(a, revokeDevice(offline, grant.id), now))),
  )
  assert.equal(pendingLinks(net, b.id).length, 0)
  await meet(b, c)
  await send(c, { type: 'cut', to: b.id, block: true })
  assert.equal(pendingLinks(net, b.id).length, 0)
  assert.equal(linkStatus(net, b.id, c.id).available, false)
  assert.equal(linkStatus(net, b.id, b.id).available, false)
  assert.equal(linkStatus(net, b.id, spare.id).available, false)
})

// Independent two-direction reference, including expired halves. Verify the
// projection from either viewpoint after every possible short prefix.
test('pair matching agrees with a one-pass reference over repeated and simultaneous signatures', () => {
  let states = 0
  const walk = (history, left, right, match, renewed) => {
    for (const viewer of [0, 1]) {
      const result = confirmations(history, viewer)
      const halves = [left, right]
      assert.equal(result.mine, halves[viewer])
      assert.equal(result.theirs, halves[1 - viewer])
      assert.equal(result.match?.mine, match?.[viewer].id)
      assert.equal(result.match?.theirs, match?.[1 - viewer].id)
      assert.equal(result.renewed, renewed)
      states++
    }
    if (history.length === 5) return
    for (const author of [0, 1])
      for (const gap of [0, windowMs - 1, windowMs]) {
        const e = { author, id: history.length + 1, time: (history.at(-1)?.time ?? now) + gap }
        const halves = [left, right]
        halves[author] = e
        const other = halves[1 - author]
        if (other && other.time + windowMs > e.time)
          walk([...history, e], null, null, halves, !!match)
        else walk([...history, e], ...halves, match, renewed)
      }
  }
  walk([], null, null, null, false)
  assert.equal(states, 18662)
})
