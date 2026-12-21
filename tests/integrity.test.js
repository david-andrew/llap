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
import { identity, sign, utf, verify } from '../protocol/events.js'
import { Network, sync } from '../protocol/network.js'
import { relay } from '../protocol/relay.js'
import { parseJson, readBounded } from '../protocol/codec.js'

const profile = async () => {
  const key = await identity()
  const wire = await sign(key, null, { type: 'profile', name: 'Mira', box: key.box, bio: '' })
  return { key, wire }
}

test('only a successful durable write can advance a relay or its public cursor', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'llap-write-'))
  const file = join(dir, 'relay.sqlite')
  const instance = await relay(file)
  const db = new DatabaseSync(file)
  const server = instance.app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    instance.close()
    db.close()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/events'
  const post = (body) =>
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
  const { key, wire } = await profile()
  const data = JSON.stringify(wire)
  db.exec("CREATE TRIGGER offline BEFORE INSERT ON log BEGIN SELECT RAISE(ABORT, 'no room'); END")
  assert.equal((await post(data)).status, 503)
  assert.equal(instance.net.people.has(key.id), false)
  assert.equal(instance.net.tip, null)
  assert.equal((await (await fetch(url)).json()).next, 0)
  db.exec('DROP TRIGGER offline')
  assert.equal((await post(data)).status, 200)
  assert.equal((await post(data)).status, 200)
  assert.equal(instance.net.events.size, 1)
  assert.equal((await post('{"v":1,' + data.slice(1))).status, 400)
  assert.equal((await post('['.repeat(13) + ']'.repeat(13))).status, 400)
  assert.equal((await post('x'.repeat(512001))).status, 413)
  const second = await instance.net.make(key, { type: 'post', text: 'One', topic: '', place: '' })
  const third = await instance.net.make(key, { type: 'post', text: 'Two', topic: '', place: '' })
  const replies = await Promise.all([post(JSON.stringify(second)), post(JSON.stringify(third))])
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409])
  assert.equal(instance.net.events.size, 2)
  db.exec("UPDATE log SET id='replaced' WHERE n=2")
  await assert.rejects(relay(file), /mismatch/)
})

test('stream bounds, UTF-8 and JSON keys have one interpretation', async () => {
  assert.throws(() => parseJson('{"v":1,"\\u0076":2}'), /Duplicate/)
  assert.throws(() => parseJson('{"body":{"to":"a","to":"b"}}'), /Duplicate/)
  assert.throws(() => parseJson(Uint8Array.from([255])))
  assert.deepEqual(parseJson('[{"v":1},{"v":2}]'), [{ v: 1 }, { v: 2 }])
  assert.deepEqual(parseJson(JSON.stringify({ a: 'I said "hi" }{[]' })), { a: 'I said "hi" }{[]' })
  await assert.rejects(
    readBounded(
      new ReadableStream({
        start(c) {
          c.enqueue(utf('abc'))
          c.enqueue(utf('def'))
          c.close()
        },
      }),
      5,
    ),
  )
})
test('sync never exposes a partial page or extends a replaced log', async (t) => {
  const { wire, key } = await profile()
  const publisher = new Network(),
    reader = new Network()
  await publisher.ingest(wire)
  const second = await publisher.make(key, { type: 'post', text: 'A', topic: '', place: '' })
  const accepted = []
  const page1 = { previous: null, events: [wire], next: 1, more: true, tip: publisher.tip }
  await publisher.ingest(second)
  const page2 = { previous: page1.tip, events: [second], next: 2, more: false, tip: publisher.tip }
  let pages = []
  t.mock.method(globalThis, 'fetch', async () => Response.json(pages.shift()))
  for (const wrong of [
    { ...page2, tip: 'changed' },
    { ...page2, previous: 'different' },
    { ...page2, events: [wire] },
    { ...page2, events: [{ ...second, time: 0 }] },
    { ...page2, more: 'false' },
    { ...page2, next: 7 },
  ]) {
    pages = [page1, wrong]
    await assert.rejects(sync(reader, '', 0, (w) => accepted.push(w.sig)))
    assert.equal(reader.events.size, 0)
    assert.equal(accepted.length, 0)
  }
  pages = [page1, page2]
  assert.equal(await sync(reader), 2)
  assert.equal(reader.tip, publisher.tip)
  await assert.rejects(sync(reader, '', 1))
})
test('only personal accounts can be created and signed names allow no control characters', async () => {
  const { key, wire } = await profile()
  assert.equal((await verify(wire)).body.type, 'profile')
  await assert.rejects(sign(key, null, { ...wire.body, kind: 'organization' }))
  await assert.rejects(
    sign(key, null, { type: 'profile', name: 'A\u202eB', box: key.box, bio: '' }),
  )
})
