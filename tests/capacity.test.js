// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { relay, reportCapacity } from '../protocol/relay.js'
import { relaySettings, historyBudget, HistoryLimit, AuthorLimit } from '../protocol/capacity.js'
import { grantDevice } from '../protocol/devices.js'
import { identity, sign } from '../protocol/events.js'
import { Network, sync, wireOf } from '../protocol/network.js'
import { TransferLimit } from '../protocol/codec.js'

const profile = (who) => ({
  type: 'profile',
  name: 'Amélie 🖖',
  bio: 'Only public practice data',
  box: who.box,
})
const post = (text) => ({ type: 'post', text, topic: '', place: '' })
const size = (o) => Buffer.byteLength(JSON.stringify(o))
async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'llap-caps-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'copy.sqlite')
}
async function start(t, options, file = ':memory:') {
  const r = await relay(file, options)
  r.app.listen(0, '127.0.0.1')
  await once(r.app, 'listening')
  let closed = false
  const stop = async () => {
    if (closed) return
    closed = true
    r.close()
    r.app.closeAllConnections()
    await new Promise((resolve) => r.app.close(resolve))
  }
  t.after(stop)
  const url = 'http://127.0.0.1:' + r.app.address().port
  const publish = async (wire) => {
    const response = await fetch(url + '/v1/events', {
      method: 'POST',
      body: JSON.stringify(wire),
      headers: { 'Content-Type': 'application/json' },
    })
    return { status: response.status, ...(await response.json()) }
  }
  const send = async (who, body) => publish(await r.net.make(who, body))
  return { ...r, url, stop, publish, send }
}
test('a nearly full log keeps a path for cuts and preserves both old records and duplicate receipts', async (t) => {
  const file = await directory(t)
  const site = await start(t, { maxRecords: 20 }, file)
  const a = await identity(),
    b = await identity()
  const original = await site.net.make(a, profile(a))
  const first = await site.publish(original)
  assert.equal(first.status, 200)
  assert.equal(site.stats().historyBytes, size(original))
  assert.equal((await site.send(b, profile(b))).status, 200)
  for (const [who, other] of [
    [a, b],
    [b, a],
  ])
    assert.equal((await site.send(who, { type: 'meet', to: other.id, epoch: [] })).status, 200)
  assert.equal(site.stats().historyStatus, 'open')
  for (let i = 4; i < 19; i++) {
    assert.equal((await site.send(a, post('Public example ' + i))).status, 200)
    if (i === 15) assert.equal(site.stats().historyStatus, 'review')
  }
  assert.equal(site.stats().historyStatus, 'reserved')
  const before = site.net.tip
  const blocked = await site.send(a, post('One too many'))
  assert.equal(blocked.code, 'history-capacity')
  assert.equal(blocked.status, 503)
  assert.equal(site.net.tip, before)
  assert.ok(site.net.canMessage(a.id, b.id))
  assert.equal((await site.send(a, { type: 'cut', to: b.id, block: true })).status, 200)
  assert.ok(!site.net.canMessage(a.id, b.id))
  assert.equal(site.stats().historyStatus, 'full')
  assert.equal((await site.send(a, { type: 'cut', to: b.id, block: false })).status, 503)
  assert.equal(site.stats().capacityStops, 2)
  assert.deepEqual(await site.publish(original), first)
  const final = site.stats()
  assert.equal(
    final.historyBytes,
    [...site.net.events.values()].reduce((sum, e) => sum + size(wireOf(e)), 0),
  )
  assert.equal(final.events, 20)
  assert.equal(final.peakInFlight, 1)
  const tip = site.net.tip
  await site.stop()
  const smaller = await start(t, { maxRecords: 2, maxHistoryBytes: 100 }, file)
  assert.equal(smaller.stats().historyBytes, final.historyBytes)
  assert.equal(smaller.stats().historyStatus, 'full')
  assert.equal(smaller.net.tip, tip)
  assert.deepEqual(await smaller.publish(original), first)
  const reader = new Network()
  await sync(reader, smaller.url)
  assert.equal(reader.tip, tip)
  assert.equal((await smaller.send(b, post('No room'))).status, 503)
})
test('a largest allowed write consumes space only after it reaches durable storage', async (t) => {
  const file = await directory(t)
  const a = await identity(),
    initial = await sign(a, null, profile(a))
  const bytes = size(initial)
  const maximum = Math.floor((bytes * 20) / 19)
  const site = await start(t, { maxHistoryBytes: maximum }, file)
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  assert.equal(site.stats().ordinaryBytes, bytes)
  db.exec("CREATE TRIGGER locked BEFORE INSERT ON log BEGIN SELECT RAISE(ABORT, 'busy'); END")
  assert.equal((await site.publish(initial)).status, 503)
  assert.equal(site.stats().historyBytes, 0)
  db.exec('DROP TRIGGER locked')
  assert.equal((await site.publish(initial)).status, 200)
  assert.equal(site.stats().historyBytes, bytes)
  assert.equal(site.stats().historyStatus, 'reserved')
  const tooSmall = await start(t, { maxHistoryBytes: bytes - 1 })
  assert.equal((await tooSmall.publish(initial)).status, 503)
  assert.equal(tooSmall.net.events.size, 0)
  assert.equal(tooSmall.stats().historyBytes, 0)
})
test('a pull over capacity leaves the source cursor and the local log together, even after restart', async (t) => {
  const file = await directory(t)
  const remote = await start(t),
    dest = await start(t, { maxRecords: 2 }, file)
  const a = await identity()
  await remote.send(a, profile(a))
  await dest.pull(remote.url)
  const checkpoint = dest.net.tip,
    bytes = dest.stats().historyBytes
  await remote.send(a, post('One'))
  await remote.send(a, post('Two'))
  await assert.rejects(dest.pull(remote.url), HistoryLimit)
  assert.equal(dest.stats().failedPulls, 1)
  assert.equal(dest.stats().capacityStops, 1)
  assert.equal(dest.stats().historyBytes, bytes)
  assert.equal(dest.net.tip, checkpoint)
  await dest.stop()
  const db = new DatabaseSync(file)
  assert.equal(db.prepare('SELECT position FROM sources').get().position, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM log').get().n, 1)
  db.close()
  const larger = await start(t, { maxRecords: 3 }, file)
  await larger.pull(remote.url)
  assert.equal(larger.stats().imported, 2)
  assert.equal(larger.stats().historyBytes, remote.stats().historyBytes)
  assert.equal(larger.net.tip, remote.net.tip)
  await larger.pull(remote.url)
  assert.equal(larger.stats().capacityStops, 0)
})

test('a streamed refresh counts decoded UTF-8 bytes cumulatively including its page envelopes', async (t) => {
  const source = new Network(),
    reader = new Network(),
    a = await identity()
  const pages = []
  for (const [i, body] of [profile(a), post('outside 🏡')].entries()) {
    const previous = source.tip
    const wire = await source.make(a, body)
    await source.ingest(wire)
    pages.push(
      JSON.stringify({ previous, tip: source.tip, events: [wire], next: i + 1, more: i === 0 }),
    )
  }
  const total = pages.reduce((n, p) => n + Buffer.byteLength(p), 0)
  let next = 0,
    accepted = 0
  const observe = () => accepted++
  t.mock.method(globalThis, 'fetch', async () => new Response(pages[next++]))
  for (const limit of [1, Buffer.byteLength(pages[0]), total - 1]) {
    next = 0
    await assert.rejects(sync(reader, '', 0, observe, { maxBytes: limit }), TransferLimit)
    assert.equal(reader.tip, null)
    assert.equal(accepted, 0)
  }
  next = 0
  await sync(reader, '', 0, observe, { maxBytes: total })
  assert.equal(accepted, 2)
  assert.equal(reader.tip, source.tip)
  await assert.rejects(sync(reader, '', 2, observe, { maxBytes: 0 }))
})

test('capacity reports contain aggregate figures only and the reserve is restricted to safety changes', async (t) => {
  const a = await identity()
  const site = await start(t)
  await site.send(a, profile(a))
  const output = []
  assert.equal(
    reportCapacity(site, undefined, () => assert.fail()),
    undefined,
  )
  const stop = reportCapacity(site, 60, (line) => output.push(line))
  stop()
  assert.equal(output.length, 1)
  const stat = JSON.parse(output[0])
  assert.equal(stat.type, 'llap.relay.v1')
  assert.equal(stat.maxHistoryBytes, 20 * 1024 * 1024)
  assert.equal(stat.maxRecords, 25000)
  assert.equal(stat.events, 1)
  assert.equal(stat.capacityStops, 0)
  assert.equal(stat.peakInFlight, 1)
  for (const value of [a.id, a.box, site.url, '127.0.0.1', 'Amélie', site.net.tip])
    assert.ok(!output[0].includes(value))
  for (const v of ['0', '1.1', '-100', 'etc', 'Infinity']) {
    assert.throws(() => relaySettings({ MAX_RECORDS: v }))
    assert.throws(() => relaySettings({ MAX_HISTORY_BYTES: v }))
    assert.throws(() => reportCapacity(site, v))
  }
  assert.throws(() => reportCapacity(site, 86401))
  assert.throws(() => historyBudget({ maxRecords: NaN }))
  assert.deepEqual(relaySettings({ MAX_RECORDS: '500', MAX_HISTORY_BYTES: '8192' }), {
    maxRecords: 500,
    maxHistoryBytes: 8192,
  })
  const budget = historyBudget({ maxRecords: 20 })
  for (const body of [
    { type: 'cut', block: true },
    { type: 'remove' },
    { type: 'device', action: 'revoke' },
    { type: 'report', reason: null },
  ])
    assert.equal(budget.prepare(19, [{ body }]).rows.length, 1)
  for (const body of [
    post('Hi'),
    { type: 'device', action: 'grant' },
    { type: 'report', reason: 'Spam' },
  ])
    assert.throws(() => budget.prepare(19, [{ body }]), HistoryLimit)
})

test('two writers racing for the last ordinary record cannot exceed the ceiling', async (t) => {
  const site = await start(t, { maxRecords: 1 })
  const a = await identity(),
    b = await identity()
  const result = await Promise.all([site.send(a, profile(a)), site.send(b, profile(b))])
  assert.deepEqual(result.map((r) => r.status).sort(), [200, 503])
  assert.equal(site.stats().events, 1)
  const stored = site.net.events.get(result.find((r) => r.status === 200).id)
  assert.equal(site.stats().historyBytes, size(wireOf(stored)))
  assert.equal(site.stats().capacityStops, 1)
})

test('a profile with no link here cannot fill a public relay', async (t) => {
  const site = await start(t)
  const stranger = await identity(),
    a = await identity(),
    b = await identity()
  for (const who of [stranger, a, b])
    assert.equal((await site.send(who, profile(who))).status, 200)
  const photo = (text) => ({
    ...post(text),
    image: 'data:image/jpeg;base64,' + 'A'.repeat(419976),
    alt: '',
  })
  assert.equal((await site.send(stranger, photo('One'))).status, 200)
  const before = site.net.tip
  const refused = await site.send(stranger, photo('Two'))
  assert.equal(refused.status, 403)
  assert.equal(refused.code, 'author-capacity')
  assert.equal(site.net.tip, before)
  assert.ok(site.stats().historyBytes < 512 * 1024)
  // Unlinking, removals and withdrawals are never held to the allowance.
  assert.equal((await site.send(stranger, { type: 'cut', to: a.id, block: true })).status, 200)
  // The same profile continues once it has a link here.
  for (const [who, other] of [
    [a, b],
    [b, a],
  ])
    assert.equal((await site.send(who, { type: 'meet', to: other.id, epoch: [] })).status, 200)
  for (const text of ['One', 'Two', 'Three'])
    assert.equal((await site.send(a, photo(text))).status, 200)
  assert.deepEqual([site.stats().authorStops, site.stats().capacityStops], [1, 0])

  const limits = { maxUnlinkedRecords: 3, maxAuthorRecords: 6 }
  assert.deepEqual(relaySettings({ MAX_UNLINKED_RECORDS: '3', MAX_AUTHOR_RECORDS: '6' }), limits)
  const small = await start(t, limits)
  for (const who of [a, b]) await small.send(who, profile(who))
  for (const text of ['One', 'Two'])
    assert.equal((await small.send(b, post(text))).status, 200)
  assert.equal((await small.send(b, post('Three'))).code, 'author-capacity')
  for (const [who, other] of [
    [a, b],
    [b, a],
  ])
    assert.equal((await small.send(who, { type: 'meet', to: other.id, epoch: [] })).status, 200)
  for (const text of ['Three', 'Four'])
    assert.equal((await small.send(b, post(text))).status, 200)
  assert.equal((await small.send(b, post('Five'))).code, 'author-capacity')
  // An invitation-only relay admits its members, so it sets no allowance of its own.
  const members = historyBudget({ accessOrigin: 'https://relay.example' })
  const event = { author: a.id, body: post('x') }
  const open = historyBudget()
  for (let n = 0; n < 100; n++) members.prepare(n, [event], () => false).commit()
  for (let n = 0; n < 64; n++) open.prepare(n, [event], () => false).commit()
  assert.throws(() => open.prepare(64, [event], () => false), AuthorLimit)
  // Records from a chosen peer or an operator's file count against the relay alone.
  assert.equal(open.prepare(64, [event]).rows.length, 1)
})

test('another profile cannot use up the space kept for a revocation', async (t) => {
  const file = await directory(t)
  const site = await start(t, { maxRecords: 60 }, file)
  const victim = await identity(),
    stranger = await identity(),
    device = await identity()
  await site.send(victim, profile(victim))
  const grant = await site.send(victim, grantDevice(device.id, device.box))
  await site.send(stranger, profile(stranger))
  let accepted = 0,
    last
  while ((last = await site.send(stranger, { type: 'cut', to: victim.id, block: false })).status === 200)
    accepted++
  // Fifty-seven ordinary places, then one of the three held places each.
  assert.equal(accepted, 55)
  assert.equal(last.code, 'author-capacity')
  assert.equal(site.stats().historyStatus, 'reserved')
  const revoke = { type: 'device', action: 'revoke', grant: grant.id, keep: grant.id }
  assert.equal((await site.send(victim, revoke)).status, 200)
  assert.equal(site.net.devices.get(grant.id).state, 'revoked')
  assert.equal((await site.send(victim, { type: 'cut', to: stranger.id, block: true })).code, 'author-capacity')
  // The same shares hold after a restart.
  await site.stop()
  const again = await start(t, { maxRecords: 60 }, file)
  assert.equal((await again.send(stranger, { type: 'cut', to: victim.id, block: true })).status, 403)
  assert.equal(again.net.events.size, 59)
})
