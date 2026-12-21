// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { identity } from '../protocol/events.js'
import { relay } from '../protocol/relay.js'

async function repeaters(t) {
  const dir = mkdtempSync(join(tmpdir(), 'llap-peer-'))
  const file = join(dir, 'destination.sqlite')
  const requests = []
  let destination = await relay(file)
  const source = await relay(':memory:')
  const sourceUrl = await listen(source)
  const second = await relay(':memory:')
  const other = await listen(second)
  const db = new DatabaseSync(file)
  const sources = [source, second]
  t.after(() => {
    db.close()
    destination.close()
    for (const r of sources) {
      r.close()
      r.app.close()
    }
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    source,
    second,
    file,
    db,
    sourceUrl,
    other,
    requests,
    get destination() {
      return destination
    },
    async restart() {
      destination.close()
      destination = await relay(file)
      requests.length = 0
    },
    async replaceSource() {
      await new Promise((r) => source.app.close(r))
      const fresh = await relay(':memory:')
      sources.push(fresh)
      await listen(fresh, Number(new URL(sourceUrl).port))
      return fresh
    },
  }
  async function listen(r, port = 0) {
    r.app.prependListener('request', (req) => {
      if (req.method === 'GET') requests.push(req.url)
    })
    r.app.listen(port, '127.0.0.1')
    await once(r.app, 'listening')
    return 'http://127.0.0.1:' + r.app.address().port
  }
}
async function send(r, me, text = 'First') {
  const wire = await r.net.make(
    me,
    r.net.people.has(me.id)
      ? { type: 'post', text, topic: '', place: '' }
      : { type: 'profile', name: text, bio: '', box: me.box },
  )
  if (!r.app.listening) {
    r.app.listen(0, '127.0.0.1')
    await once(r.app, 'listening')
  }
  const response = await fetch('http://127.0.0.1:' + r.app.address().port + '/v1/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(wire),
  })
  assert.equal(response.status, 200)
  return (await response.json()).id
}
test('each repeater restores the precise remote log order independently of local order', async (t) => {
  const r = await repeaters(t)
  const a = await identity(),
    b = await identity()
  const first = await send(r.source, a)
  const second = await send(r.second, b)
  const other = r.other
  await r.source.pull(other)
  await r.second.pull(r.sourceUrl)
  assert.deepEqual([...r.source.net.events.keys()], [first, second])
  assert.deepEqual([...r.second.net.events.keys()], [second, first])
  await r.destination.pull(other)
  await r.destination.pull(r.sourceUrl + '/')
  assert.deepEqual([...r.destination.net.events.keys()], [second, first])
  await r.restart()
  const third = await send(r.source, a, 'After a restart')
  await Promise.all([r.destination.pull(r.sourceUrl), r.destination.pull(r.sourceUrl + '/')])
  await r.destination.pull(other)
  assert.deepEqual(r.requests, ['/v1/events?after=2', '/v1/events?after=2'])
  assert.deepEqual([...r.destination.net.events.keys()], [second, first, third])
  assert.equal(r.destination.stats().pulls, 2)
  assert.equal(r.destination.stats().imported, 1)
  assert.equal(r.destination.stats().failedPulls, 0)
  assert.ok(!JSON.stringify(r.destination.stats()).includes('127.0.0.1'))
  assert.ok(!JSON.stringify(r.destination.stats()).includes(a.id))
})
test('a replaced source stays paused across a restart, even when its new history is longer', async (t) => {
  const r = await repeaters(t)
  await send(r.source, await identity())
  await r.destination.pull(r.sourceUrl)
  const tip = r.destination.net.tip
  const other = await r.replaceSource()
  const replacement = await identity()
  await send(other, replacement)
  await send(other, replacement, 'A different prefix')
  for (let n = 0; n < 2; n++) {
    await r.restart()
    await assert.rejects(r.destination.pull(r.sourceUrl), /history changed/)
    assert.deepEqual(r.requests, ['/v1/events?after=1'])
    assert.equal(r.destination.net.tip, tip)
    assert.equal(r.destination.stats().failedPulls, 1)
    assert.equal(r.destination.net.people.has(replacement.id), false)
  }
})
test('a failure to store peer progress rolls back all new public records', async (t) => {
  const r = await repeaters(t)
  const a = await identity()
  await send(r.source, a)
  await r.destination.pull(r.sourceUrl)
  const tip = r.destination.net.tip
  await send(r.source, a, 'One')
  await send(r.source, a, 'Two')
  r.db.exec(
    "CREATE TRIGGER offline BEFORE INSERT ON source_events WHEN new.n=3 BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  )
  await assert.rejects(r.destination.pull(r.sourceUrl))
  assert.equal(r.destination.net.tip, tip)
  assert.equal(r.db.prepare('SELECT count(*) AS n FROM log').get().n, 1)
  assert.equal(r.db.prepare('SELECT count(*) AS n FROM source_events').get().n, 1)
  r.db.exec('DROP TRIGGER offline')
  await r.restart()
  await r.destination.pull(r.sourceUrl)
  assert.deepEqual(r.requests, ['/v1/events?after=1'])
  assert.equal(r.destination.net.tip, r.source.net.tip)
  assert.equal(r.destination.net.events.size, 3)
})
test('a missing source position cannot silently reset the checkpoint', async (t) => {
  const r = await repeaters(t)
  const a = await identity()
  await send(r.source, a)
  await send(r.source, a, 'Afterwards')
  await r.destination.pull(r.sourceUrl)
  const tip = r.destination.net.tip
  r.db.exec('DELETE FROM source_events WHERE n=2')
  await r.restart()
  await assert.rejects(r.destination.pull(r.sourceUrl), /checkpoint|position/)
  assert.deepEqual(r.requests, [])
  assert.equal(r.destination.net.tip, tip)
})
