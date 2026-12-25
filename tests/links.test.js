// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network, windowMs, wireOf } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import {
  linkStatus,
  pendingLinks,
  withdrawConfirmation,
  confirmations,
  lapsedConfirmations,
  lapseConfirmation,
} from '../protocol/links.js'
import { merge } from '../protocol/transfer.js'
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

function emptyPair() {
  const net = new Network()
  for (const id of ['A', 'B']) {
    net.people.set(id, { id })
    net.edges.set(id, new Set())
  }
  return net
}

test('delayed runs agree after every arrival, including already copied networks', () => {
  let seed = 302
  const random = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * n)
  }
  const check = (net, sorted) => {
    const run = net.confirmations.get('A/B')
    assert.equal(run.length, sorted.length)
    assert.deepEqual([...run], sorted)
    for (const [self, other] of [
      ['A', 'B'],
      ['B', 'A'],
    ]) {
      const expected = confirmations(sorted, self)
      const state = confirmations(run, self)
      assert.deepEqual(state, expected)
      assert.equal(net.meets.get(self + '/' + other) ?? null, expected.mine)
      assert.equal(net.checked.get(self + '/' + other), expected.match?.time)
      assert.equal(net.edges.get(self).has(other), !!expected.match)
      assert.equal(net.renewed.has(self + '/' + other), expected.renewed)
      // Readers get their own result, even when a snapshot shares the tree.
      if (state.match) state.match.mine = 'changed'
      assert.deepEqual(confirmations(run, self), expected)
    }
  }
  for (let sample = 0; sample < 36; sample++) {
    const net = emptyPair()
    const sorted = []
    let snapshot
    const count = 96
    const ids = Array.from({ length: count }, (_, i) => String(i).padStart(3, '0'))
    for (let i = 0; i < count; i++) {
      const author = random(5) <= sample % 4 ? 'A' : 'B'
      const to = author === 'A' ? 'B' : 'A'
      const id = ids.splice(random(ids.length), 1)[0]
      const time = now + random(24) * windowMs + random(3) - 1
      const event = { id, time, author, body: { to } }
      sorted.push(event)
      sorted.sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : 1))
      net.confirm(event, to)
      check(net, sorted)
      if (i === 37) snapshot = [net.copy(), sorted.slice()]
    }
    check(...snapshot)
  }
})

test('ordered, reversed and single-author batches do bounded work on long check-in histories', () => {
  const n = 4096
  let reads = 0
  const events = Array.from({ length: n }, (_, i) => ({
    id: String(i),
    get author() {
      reads++
      return i % 2 ? 'B' : 'A'
    },
    get time() {
      reads++
      return now + i
    },
    body: { to: i % 2 ? 'A' : 'B' },
  }))
  for (const order of [
    events,
    events.toReversed(),
    [...events.filter((_, i) => !(i % 2)), ...events.filter((_, i) => i % 2)],
  ]) {
    const net = emptyPair()
    reads = 0
    for (const event of order) net.confirm(event, event.body.to)
    assert.ok(reads < 20 * n * Math.log2(n), String(reads))
    reads = 0
    for (let i = 0; i < 100; i++)
      assert.equal(linkStatus(net, 'A', 'B', now + n).match.time, now + n - 1)
    assert.ok(reads <= 1000, String(reads))
  }
})

test('an unanswered first confirmation lapses and a late answer cannot complete it', async () => {
  const day = 864e5,
    then = Date.now() - 30 * day
  const net = new Network()
  const a = await identity(),
    b = await identity()
  for (const [key, name] of [
    [a, 'Ana'],
    [b, 'Ben'],
  ])
    await net.ingest(
      await net.make(key, { type: 'profile', name, bio: '', box: key.box }, then - 5000),
    )
  const half = await net.ingest(await net.make(a, { type: 'meet', to: b.id, epoch: [] }, then))
  assert.deepEqual(lapsedConfirmations(net, a, then + windowMs - 1), [])
  assert.deepEqual(lapsedConfirmations(net, b), [])
  const held = lapsedConfirmations(net, a)
  assert.deepEqual(held, [{ peer: b.id, half: half.id }])

  // Thirty days on, the other side signs a time one second after the first.
  const late = await net.make(b, { type: 'meet', to: a.id, epoch: [] }, then + 1000)
  await assert.rejects(net.copy().ingest(late, true), /clock/)
  const others = net.copy()
  await others.replay(late)
  assert.ok(others.canMessage(a.id, b.id))

  // The signer's own copy resets each lapsed half on whatever it accepted.
  for (const before of [true, false]) {
    const mine = net.copy()
    if (!before) await mine.replay(late)
    for (const { peer, half } of held)
      await mine.ingest(await mine.make(a, lapseConfirmation(mine, a, peer, half)))
    if (before) await mine.replay(late)
    assert.equal(linkStatus(mine, a.id, b.id).direct, false)
    assert.equal(mine.canMessage(a.id, b.id), false)
    assert.deepEqual(lapsedConfirmations(mine, a), [])
    // Anyone who took the late pair for a link follows the reset.
    const { next } = await merge(others, mine)
    assert.equal(next.canMessage(a.id, b.id), false)
  }
  assert.throws(() => lapseConfirmation(net, a, b.id, late.id), /changed/)
})

test('a lapsed check-in or another device’s half is never reset', async () => {
  const hour = 36e5,
    then = Date.now() - 5 * hour
  const net = new Network()
  const a = await identity(),
    b = await identity(),
    phone = await identity()
  for (const key of [a, b])
    await net.ingest(
      await net.make(key, { type: 'profile', name: 'Person', bio: '', box: key.box }, then),
    )
  const meet = async (from, to, time) =>
    net.ingest(await net.make(from, { type: 'meet', to: to.id, epoch: net.epoch(a.id, b.id) }, time))
  await meet(a, b, then)
  await meet(b, a, then + 1000)
  const again = await meet(a, b, then + hour)
  assert.deepEqual(lapsedConfirmations(net, a), [])
  assert.throws(() => lapseConfirmation(net, a, b.id, again.id), /changed/)
  // A late answer to a check-in refreshes a link that already exists.
  await meet(b, a, then + hour + 1000)
  assert.throws(() => lapseConfirmation(net, a, b.id, again.id), /changed/)
  assert.ok(linkStatus(net, a.id, b.id).direct)

  const c = await identity()
  await net.ingest(
    await net.make(c, { type: 'profile', name: 'Cy', bio: '', box: c.box }, then),
  )
  const grant = await net.ingest(await net.make(a, grantDevice(phone.id, phone.box), then))
  const second = { ...phone, id: a.id, device: phone.id, grant: grant.id }
  const half = await net.ingest(
    await net.make(second, { type: 'meet', to: c.id, epoch: [] }, then + hour),
  )
  assert.deepEqual(lapsedConfirmations(net, a), [])
  assert.deepEqual(lapsedConfirmations(net, second), [{ peer: c.id, half: half.id }])
  assert.throws(() => lapseConfirmation(net, second, c.id, half.id), /original device/)
})
