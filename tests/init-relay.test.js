// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm, writeFile, readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { identity } from '../protocol/events.js'
import { pack } from '../protocol/transfer.js'
import { Network, sync } from '../protocol/network.js'
import { relay } from '../protocol/relay.js'
import { initializeRelay } from '../examples/init-relay.js'

async function sample(t) {
  const dir = await mkdtemp(join(tmpdir(), 'llap-init-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'seed.llap'),
    target = join(dir, 'new.sqlite')
  const net = new Network(),
    a = await identity(),
    b = await identity()
  const add = async (who, body) => net.ingest(await net.make(who, body))
  for (const u of [a, b]) await add(u, { type: 'profile', name: 'A person', bio: '', box: u.box })
  for (const [u, v] of [
    [a, b],
    [b, a],
  ])
    await add(u, { type: 'meet', to: v.id, epoch: [] })
  const post = await add(a, { type: 'post', text: 'Meet at the orchard', topic: '', place: '' })
  await add(a, { type: 'remove', parent: post.id })
  const packet = await pack(net, a),
    raw = JSON.stringify(packet)
  const settings = { root: a.id, tip: packet.tip }
  await writeFile(file, raw)
  return { a, b, net, dir, settings, file, target, packet, raw, post }
}
test('a new relay starts at the exact verified browser checkpoint and can extend it', async (t) => {
  const { a, b, net, settings, file, target, post } = await sample(t)
  const result = spawnSync(
    process.execPath,
    ['examples/init-relay.js', '--public-history', file, target, JSON.stringify(settings)],
    { encoding: 'utf8', cwd: new URL('..', import.meta.url) },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Prepared 6 signed records/)
  for (const field of [a.id, b.id, settings.tip, 'orchard'])
    assert.ok(!result.stdout.includes(field))
  if (process.platform !== 'win32') assert.equal((await stat(target)).mode & 0o777, 0o600)
  const r = await relay(target)
  r.app.listen(0, '127.0.0.1')
  await once(r.app, 'listening')
  const url = 'http://127.0.0.1:' + r.app.address().port
  t.after(() => {
    r.app.closeAllConnections()
    r.app.close()
    r.close()
  })
  assert.equal(r.net.tip, net.tip)
  assert.equal(r.net.canMessage(a.id, b.id), true)
  assert.ok(r.net.removed.has(post.id))
  await assert.rejects(r.initialize('', settings), /empty relay/)
  const incoming = await net.make(a, { type: 'cut', to: b.id, block: true })
  const response = await fetch(url + '/v1/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(incoming),
  })
  assert.equal(response.status, 200)
  await sync(net, url, net.events.size)
  assert.equal(net.tip, r.net.tip)
  assert.equal(net.canMessage(a.id, b.id), false)
  assert.equal((await fetch(url + '/v1/initialize', { method: 'POST' })).status, 404)
})

test('no new database on mismatch, expiry settings, capacity failure, unreadable transfer or collision', async (t) => {
  const { file, dir, target, b, settings, packet } = await sample(t)
  const pending = async (selected = settings, budget) => {
    await assert.rejects(initializeRelay(file, target, selected, budget))
    assert.deepEqual(await readdir(dir), ['seed.llap'])
  }
  await pending({ ...settings, root: b.id })
  await pending({ ...settings, tip: b.id })
  await pending({ ...settings, until: Date.now() + 5000 })
  await pending(settings, { maxRecords: 5 })
  await pending(settings, { maxHistoryBytes: 512 })
  const [first, second, ...rest] = packet.events
  await writeFile(file, JSON.stringify({ ...packet, events: [second, first, ...rest] }))
  await pending()
  await writeFile(file, 'Not a network file')
  await pending()
  await writeFile(target + '-wal', 'existing')
  await assert.rejects(initializeRelay(file, target, settings), /new database/)
  assert.equal(await readFile(target + '-wal', 'utf8'), 'existing')
  await writeFile(target, 'original file')
  await assert.rejects(initializeRelay(file, target, settings), /new database/)
  assert.equal(await readFile(target, 'utf8'), 'original file')
})

test('failed database writes roll back every seed record and leave the full budget available', async (t) => {
  const { raw, target, settings, net } = await sample(t)
  const r = await relay(target, { maxRecords: net.events.size })
  const db = new DatabaseSync(target)
  t.after(() => {
    db.close()
    r.close()
  })
  db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON log WHEN NEW.n=4 BEGIN SELECT RAISE(ABORT,'test storage error'); END;",
  )
  await assert.rejects(r.initialize(raw, settings), /test storage error/)
  assert.equal(r.net.tip, null)
  assert.equal(r.stats().imported, 0)
  assert.equal(r.stats().historyBytes, 0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM log').get().n, 0)
  db.exec('DROP TRIGGER fail')
  await r.initialize(raw, settings)
  assert.equal(r.net.tip, net.tip)
  assert.equal(r.stats().historyStatus, 'full')
  assert.equal(r.stats().imported, net.events.size)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM log').get().n, net.events.size)
  await assert.rejects(r.initialize(raw, settings), /empty relay/)
})

test('two operators racing for a new name cannot replace one another’s database', async (t) => {
  const { file, target, dir, settings } = await sample(t)
  const results = await Promise.allSettled([
    initializeRelay(file, target, settings),
    initializeRelay(file, target, settings),
  ])
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected'])
  assert.deepEqual((await readdir(dir)).sort(), ['new.sqlite', 'seed.llap'])
  const r = await relay(target)
  assert.equal(r.net.tip, settings.tip)
  r.close()
})
