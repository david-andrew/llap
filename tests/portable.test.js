// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { identity, sign, verify, qrText, readQr } from '../protocol/events.js'
import { challenge, readRequest, matchingProof, answerRequest } from '../protocol/membership.js'
import { requestProof } from '../protocol/approval.js'
import { relay } from '../protocol/relay.js'

test('validators distinguish required, optional, malformed and unknown fields', async () => {
  const key = await identity()
  const p = { type: 'profile', name: 'Avery', bio: '🖖', box: key.box }
  const stamp = Date.now()
  for (const b of [
    { ...p, kind: 'business' },
    { ...p, kind: undefined },
    { ...p, name: '\ud800' },
    { ...p, name: '\x00' },
    { ...p, name: '  \t' },
    { ...p, bio: null },
    { ...p, box: key.box + '=' },
    { ...p, id: key.id },
    { type: 'toString' },
    { type: 'vote', parent: key.box, value: '1' },
    { type: 'cut', to: key.id, block: 0 },
    { type: 'meet', to: key.box, epoch: [,] },
    { type: 'report', to: key.box, reason: 'Other' },
    { type: 'post', text: 'one', topic: '', place: '', image: 'https://example.org/image.jpg' },
    { type: 'dm', iv: '0000000000000000', to: key.box, cipher: 'abc' },
  ])
    await assert.rejects(sign(key, null, b, stamp), /fields/)
  for (const t of [1.2, -1, Infinity, NaN, -0, 2 ** 54])
    await assert.rejects(sign(key, null, p, t), /fields/)
  const wire = await sign(key, null, p)
  assert.equal((await verify(wire)).body.kind, 'person')
  assert.equal(readQr(qrText(key.id)), key.id)
  assert.equal(readQr(qrText(key.id) + '\n'), undefined)
  assert.throws(() => qrText(key.id + '='))
  const { request } = challenge('https://app.test')
  assert.throws(() => readRequest({ ...request, origin: 'https://app.test/path' }))
  assert.throws(() => readRequest({ ...request, nonce: ' '.repeat(43) }))
})

test('a browser response belongs to one exact request and only contains public fields', async () => {
  const actor = await identity()
  const { request } = challenge('https://app.test')
  const proof = await answerRequest(actor, request)
  assert.deepEqual(matchingProof(request, proof), proof)
  assert.throws(() => matchingProof(request, { ...proof, profile: { name: 'Unneeded' } }))
  assert.throws(() => matchingProof({ ...request, origin: 'https://other.test' }, proof))
  assert.throws(() => matchingProof(challenge(request.origin).request, proof))
  await assert.rejects(
    requestProof('https://provider.test', request, { signal: AbortSignal.abort() }),
    { name: 'AbortError' },
  )
  await assert.rejects(requestProof('http://provider.test', request), /HTTPS/)
})
test('signing and verification take a new immutable snapshot across awaits', async () => {
  const key = await identity()
  const meet = { type: 'meet', to: key.box, epoch: [] }
  const signing = sign(key, null, meet)
  meet.epoch.push(key.id)
  const wire = await signing
  assert.deepEqual(wire.body.epoch, [])
  const verifying = verify(wire)
  wire.body.epoch.push(key.box)
  const verified = await verifying
  assert.deepEqual(verified.body.epoch, [])
  assert.throws(() => verified.body.epoch.push(key.id))
  await assert.rejects(verify(wire))
})

test('the built-in relay handles cross-origin readers, streams updates and bounds requests', async (t) => {
  const r = await relay(':memory:')
  const server = r.app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    r.close()
    server.close()
  })
  const base = 'http://127.0.0.1:' + server.address().port + '/v1/'
  const url = base + 'events'
  const opts = await fetch(url, { method: 'OPTIONS' })
  assert.equal(opts.status, 204)
  assert.match(opts.headers.get('access-control-allow-methods'), /POST/)
  assert.equal(opts.headers.get('access-control-allow-origin'), '*')
  assert.equal((await fetch(url + '?after=0&after=1')).status, 400)
  assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 415)
  const headers = { 'Content-Type': 'application/json; charset=utf-8' }
  const incoming = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 9; i++) controller.enqueue(new Uint8Array(64000))
      controller.close()
    },
  })
  assert.equal(
    (await fetch(url, { method: 'POST', headers, body: incoming, duplex: 'half' })).status,
    413,
  )
  const events = (await fetch(base + 'updates')).body.getReader()
  const part = async () => new TextDecoder().decode((await events.read()).value)
  assert.equal(await part(), 'data: 0\n\n')
  const me = await identity()
  const first = await sign(me, null, { type: 'profile', name: 'A', bio: '', box: me.box })
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(first) })
  assert.equal(response.status, 200)
  assert.equal(await part(), 'data: 1\n\n')
  assert.equal(r.stats().submitted, 1)
  assert.equal(r.stats().rejected, 3)
  assert.equal(r.stats().subscribers, 1)
  assert.equal(r.stats().inFlight, 0)
  assert.ok(!JSON.stringify(r.stats()).includes(me.id))
  await events.cancel()
})
