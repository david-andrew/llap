// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { identity, verify, encrypt, decrypt, sign, codeFor } from '../protocol/events.js'
import { Network, windowMs, wireOf, sync } from '../protocol/network.js'
import { relay } from '../protocol/relay.js'
import { once } from 'node:events'

async function setup(n = 3) {
  const net = new Network(),
    keys = await Promise.all(Array.from({ length: n }, () => identity()))
  const ids = keys.map((k) => k.id)
  const send = async (i, b, t) => net.ingest(await net.make(keys[i], b, t))
  const meet = (i, j, t) =>
    send(i, { type: 'meet', to: ids[j], epoch: net.epoch(ids[i], ids[j]) }, t)
  const link = async (i, j, t) => {
    await meet(i, j, t)
    await meet(j, i, t)
  }
  for (const [i, k] of keys.entries())
    await send(i, { type: 'profile', name: 'P' + i, bio: '', box: k.box })
  return { net, keys, ids, send, link, meet }
}
test('identity retries only a failed key generation once and keeps the same parameters', async (t) => {
  const generate = crypto.subtle.generateKey.bind(crypto.subtle)
  const seen = []
  const failed = new Set()
  t.mock.method(crypto.subtle, 'generateKey', async (...args) => {
    seen.push(args)
    const [name] = args
    if (!failed.has(name)) {
      failed.add(name)
      throw new DOMException('Interrupted', 'OperationError')
    }
    return generate(...args)
  })
  const { net, ids } = await setup(1)
  assert.ok(net.people.has(ids[0]))
  assert.deepEqual(seen, [
    ['Ed25519', true, ['sign', 'verify']],
    ['Ed25519', true, ['sign', 'verify']],
    ['X25519', true, ['deriveBits']],
    ['X25519', true, ['deriveBits']],
  ])
})
test('identity surfaces repeated generation failures and unsupported algorithms', async (t) => {
  let attempts = 0
  let failure = new DOMException('Interrupted', 'OperationError')
  t.mock.method(crypto.subtle, 'generateKey', async () => {
    attempts++
    throw failure
  })
  await assert.rejects(identity(), (e) => e === failure)
  assert.equal(attempts, 2)
  attempts = 0
  failure = new DOMException('Unavailable', 'NotSupportedError')
  await assert.rejects(identity(), (e) => e === failure)
  assert.equal(attempts, 1)
})
test('canonical signatures bind all fields, history and identities', async () => {
  const { net, keys, ids } = await setup()
  const w = await net.make(keys[0], { type: 'app', namespace: 'example.test', data: 'hi' })
  await assert.rejects(verify({ ...w, time: w.time - 1 }))
  await assert.rejects(verify({ ...w, author: ids[1] }))
  await assert.rejects(verify({ ...w, extra: 1 }))
  await assert.rejects(net.ingest(await sign(keys[0], null, w.body)))
  await net.ingest(w)
  await net.ingest(w)
  assert.equal(net.events.size, 4)
  assert.equal((await codeFor(ids[0])).length, 20)
})
test('two recent attestations required, withdrawal invalidates both, reconfirmation updates age', async () => {
  const {
    net,
    ids: [a, b, c],
    meet,
    link,
    send,
  } = await setup()
  await meet(1, 0, Date.now() - windowMs - 100)
  await meet(0, 1)
  assert.equal(net.paths(a).size, 1)
  await meet(1, 0)
  assert.deepEqual(net.paths(a).get(b), [a, b])
  await link(1, 2)
  assert.deepEqual(net.paths(a).get(c), [a, b, c])
  const prior = net.checked.get(a + '/' + b)
  await link(0, 1, prior + 2000)
  assert.equal(net.checked.get(a + '/' + b), prior + 2000)
  await send(1, { type: 'cut', to: a, block: false })
  assert.equal(net.paths(a).size, 1)
  await assert.rejects(send(0, { type: 'meet', to: b, epoch: [] }))
  await meet(1, 0)
  assert.equal(net.paths(a).size, 1)
  await meet(0, 1)
  assert.equal(net.paths(a).size, 3)
})
test('encrypted messages require current paths at both endpoints and honor blocks', async () => {
  const {
    net,
    keys,
    ids: [a, b, c],
    send,
    link,
  } = await setup()
  const body = await encrypt(keys[0], c, keys[2].box, 'private words')
  assert.ok(!JSON.stringify(body).includes('private words'))
  await assert.rejects(send(0, body))
  await link(0, 1)
  await link(1, 2)
  const event = await send(0, body)
  assert.equal(await decrypt(keys[2], keys[0].box, event), 'private words')
  assert.equal(await decrypt(keys[0], keys[2].box, event), 'private words')
  await assert.rejects(decrypt(keys[1], keys[2].box, event))
  await assert.rejects(send(0, body))
  await send(2, { type: 'cut', to: a, block: true })
  assert.equal(net.paths(a).has(c), false)
  await assert.rejects(send(0, await encrypt(keys[0], c, keys[2].box, 'hello')))
  await assert.rejects(link(0, 2))
  await send(2, { type: 'cut', to: a, block: false })
  await send(1, { type: 'cut', to: c, block: false })
  assert.equal(net.paths(a).has(b), true)
  await assert.rejects(send(0, await encrypt(keys[0], c, keys[2].box, 'hello')))
})
test('only one contribution per first hop, no weight via the subject', async () => {
  const {
    net,
    ids: [a, b, c, d, e, f, g],
    link,
    send,
  } = await setup(7)
  for (const [i, j] of [
    [0, 1],
    [1, 2],
    [1, 3],
    [1, 4],
    [4, 5],
    [0, 6],
  ])
    await link(i, j)
  for (const i of [2, 3, 5]) await send(i, { type: 'report', to: e, reason: 'Spam' })
  assert.equal(net.concerns(a, e).total, 0.5)
  assert.equal(net.concerns(a, e).sources.find((r) => r.author === f)?.weight, 0)
  assert.deepEqual(net.gateways(a, e), [b])
  await send(6, { type: 'report', to: e, reason: 'Suspected bot' })
  assert.equal(net.concerns(a, e).total, 1.5)
  await send(6, { type: 'report', to: e, reason: null })
  assert.equal(net.concerns(a, e).total, 0.5)
  await link(6, 4)
  assert.deepEqual(net.gateways(a, e), [])
})
test('independent relays exchange signed records and enforce cuts', async (t) => {
  const {
    net,
    ids: [a, b],
    link,
    send,
  } = await setup()
  await link(0, 1)
  const one = await relay(':memory:'),
    two = await relay(':memory:')
  const server = one.app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    one.close()
    two.close()
    server.close()
  })
  const url = 'http://127.0.0.1:' + server.address().port
  async function publish(w) {
    return fetch(url + '/v1/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(w),
    })
  }
  for (const e of net.events.values()) assert.equal((await publish(wireOf(e))).status, 200)
  assert.equal((await publish({})).status, 400)
  await two.pull(url)
  await two.pull(url)
  assert.equal(two.net.paths(a).has(b), true)
  await publish(wireOf(await send(1, { type: 'cut', to: a, block: false })))
  await two.pull(url)
  assert.equal(two.net.paths(a).has(b), false)
  const copy = new Network()
  assert.equal(await sync(copy, url), net.events.size)
  assert.deepEqual([...copy.events.keys()], [...net.events.keys()])
})
test('a recipient can exclude an intermediary without the sender blocking it', async () => {
  const {
    ids: [a, b, c, d],
    send,
    net,
    link,
    keys,
  } = await setup(4)
  await link(0, 1)
  await link(1, 2)
  await link(2, 3)
  await send(3, { type: 'cut', to: b, block: true })
  assert.equal(net.paths(a).has(d), true)
  assert.equal(net.canMessage(a, d), false)
  await assert.rejects(send(0, await encrypt(keys[0], d, keys[3].box, 'requires both paths')))
})
import { challenge, answerRequest } from '../protocol/membership.js'
test('another app can check account control with a single-use, origin-bound request', async () => {
  const {
    link,
    keys,
    ids: [a, b, c],
    net,
  } = await setup()
  await link(0, 1)
  const check = challenge('https://example.org')
  const result = await answerRequest(keys[1], check.request)
  await assert.rejects(check.check({ ...result, id: c }, net, a))
  await assert.rejects(challenge('https://other.example').check(result, net, a))
  assert.deepEqual(await check.check(result, net, a), { id: b, connected: true, hops: 1 })
  await assert.rejects(check.check(result, net, a))
  const second = challenge('https://example.org')
  assert.deepEqual(await second.check(await answerRequest(keys[2], second.request), net, a), {
    id: c,
    connected: false,
    hops: null,
  })
})
test('unrelated profiles cannot reply, rate, report or remove a post', async () => {
  const {
    ids: [a],
    send,
    link,
    net,
  } = await setup()
  const p = await send(0, { type: 'post', text: 'Hello', place: '', topic: '' })
  await assert.rejects(send(1, { type: 'reply', parent: p.id, text: 'Hi' }))
  await assert.rejects(send(1, { type: 'vote', parent: p.id, value: 1 }))
  await assert.rejects(send(1, { type: 'report', to: a, reason: 'Spam' }))
  await link(0, 1)
  await send(1, { type: 'reply', parent: p.id, text: 'Hi' })
  await assert.rejects(send(1, { type: 'remove', parent: p.id }))
  await send(0, { type: 'remove', parent: p.id })
  assert.ok(net.removed.has(p.id))
})
import { extension } from '../protocol/extensions.js'
test('a client can consume application records without loading peer code', async () => {
  const {
    net,
    ids: [a],
    link,
    send,
  } = await setup()
  const tool = extension('example.status', (x) => {
    if (typeof x !== 'string') throw Error()
    return x
  })
  await send(1, tool.event('offline'))
  await send(1, { type: 'app', namespace: 'example.status', data: '{}' })
  assert.equal(tool.read(net, a).length, 0)
  await link(0, 1)
  assert.deepEqual(
    tool.read(net, a).map((r) => r.value),
    ['offline'],
  )
})
import { readFileSync } from 'node:fs'
import { readQr } from '../protocol/events.js'
test('published wire vectors replay identically', async () => {
  const v = JSON.parse(readFileSync(new URL('../docs/vectors.json', import.meta.url), 'utf8'))
  const state = new Network()
  for (const w of v.events) await state.ingest(w)
  assert.deepEqual([...state.events.keys()], v.ids)
  const root = readQr(v.qr)
  assert.equal(await codeFor(root), v.manual)
  assert.equal(state.paths(root).size, 2)
})
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
test('SQLite replay restores profiles and links after restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'llap-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'test.sqlite')
  const {
    net,
    link,
    ids: [a, b],
  } = await setup(2)
  await link(0, 1)
  const r = await relay(file)
  const server = r.app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port
  try {
    for (const e of net.events.values()) {
      const result = await fetch(url + '/v1/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(wireOf(e)),
      })
      assert.equal(result.status, 200)
    }
  } finally {
    r.close()
    server.close()
  }
  const restarted = await relay(file)
  try {
    assert.equal(restarted.net.canMessage(a, b), true)
    assert.deepEqual(restarted.net.heads, net.heads)
  } finally {
    restarted.close()
  }
})
