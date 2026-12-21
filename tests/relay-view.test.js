// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { Network, wireOf } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { RelayView } from '../protocol/relay-view.js'

const ids = (n) => [...n.events.keys()]
async function replay(records) {
  const n = new Network()
  for (const e of records) await n.replay(wireOf(e))
  return n
}
async function setup(t) {
  const owner = await identity(),
    peer = await identity(),
    other = await identity()
  const remote = new Network()
  const add = async (who, body) => remote.ingest(await remote.make(who, body))
  for (const key of [owner, peer, other])
    await add(key, { type: 'profile', name: 'A person', box: key.box, bio: '' })
  for (const [a, b] of [
    [owner, peer],
    [peer, owner],
  ])
    await add(a, { type: 'meet', to: b.id, epoch: [] })
  const [a, b, c, x, y] = [...remote.events.values()]
  const local = await replay([b, a, y, x])
  const requests = []
  let serving = remote
  const service = createServer((req, res) => {
    const after = Number(new URL(req.url, 'http://local').searchParams.get('after'))
    requests.push([req.method, after])
    const events = [...serving.events.values()].slice(after, after + 2).map(wireOf)
    const next = after + events.length
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        events,
        next,
        previous: serving.checkpoints[after - 1] ?? null,
        tip: serving.checkpoints[next - 1] ?? null,
        more: next < serving.events.size,
      }),
    )
  }).listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(() => {
    service.closeAllConnections()
    service.close()
  })
  return {
    a,
    b,
    c,
    x,
    y,
    owner,
    peer,
    local,
    remote,
    requests,
    add,
    base: 'http://127.0.0.1:' + service.address().port,
    serve: (n) => {
      serving = n
    },
  }
}

test('a first visit preserves the local order, fills gaps and resumes each exact replica after a restart', async (t) => {
  const { owner, peer, local, remote, base, c, add, requests } = await setup(t)
  const original = ids(local)
  const client = new RelayView(base)
  const first = await client.join(local)
  assert.deepEqual(ids(local), original)
  assert.deepEqual(ids(first.next), [...original, c.id])
  assert.equal(first.tip, remote.tip)
  assert.equal(first.position.local, first.next.tip)
  assert.equal(first.position.source, base)
  assert.deepEqual(first.position.order, [1, 0, 4, 3, 2])
  assert.equal(first.next.canMessage(owner.id, peer.id), true)
  assert.deepEqual(requests, [
    ['GET', 0],
    ['GET', 2],
    ['GET', 4],
  ])
  local.replace(first.next)
  const post = await add(owner, { type: 'post', text: 'Hello', topic: '', place: '' })
  const second = await client.refresh(local, first.position)
  assert.equal(requests.at(-1)[1], 5)
  assert.deepEqual(second.position.order, first.position.order)
  assert.equal(second.tip, remote.tip)
  assert.deepEqual(ids(second.next), [...original, c.id, post.id])
  const saved = JSON.parse(JSON.stringify(second.position))
  const restored = await replay([...second.next.events.values()])
  await add(peer, { type: 'cut', to: owner.id, block: true })
  const third = await new RelayView(base).refresh(restored, saved)
  assert.equal(requests.at(-1)[1], 6)
  assert.equal(third.tip, remote.tip)
  assert.equal(third.next.canMessage(owner.id, peer.id), false)
  assert.equal(third.next.blocked(owner.id, peer.id), true)
  assert.equal(restored.canMessage(owner.id, peer.id), true)
  restored.replace(third.next)
  assert.deepEqual(new Set(ids(restored)), new Set(ids(remote)))
})

test('a server cannot silently switch its earlier order on the next refresh or on restart', async (t) => {
  const { base, local, serve, a, b, c, x, y } = await setup(t)
  const client = new RelayView(base)
  const first = await client.join(local)
  local.replace(first.next)
  const before = local.tip
  // Exact same five events, but a different server prefix.
  serve(await replay([a, c, b, x, y]))
  for (const reader of [client, new RelayView(base)])
    await assert.rejects(reader.refresh(local, first.position), /history changed/)
  assert.equal(local.tip, before)
  serve(await replay([c, b, a, x]))
  await assert.rejects(client.join(local), /missing/)
  assert.equal(local.tip, before)
})

test('an absent local record is never replaced by a longer remote list', async (t) => {
  const { base, local, owner, remote, requests } = await setup(t)
  const different = await local.make(owner, {
    type: 'post',
    text: 'Local only',
    topic: '',
    place: '',
  })
  await local.ingest(different)
  const longer = await remote.make(owner, {
    type: 'post',
    text: 'Remote only',
    topic: '',
    place: '',
  })
  await remote.ingest(longer)
  const before = local.tip
  await assert.rejects(new RelayView(base).join(local), /missing/)
  assert.ok(requests.every(([verb]) => verb === 'GET'))
  assert.equal(local.tip, before)
})

test('a persisted position belongs to this exact local log and source and must reproduce the saved checkpoint', async (t) => {
  const { local, base, remote, requests } = await setup(t)
  const client = new RelayView(base)
  const { next, position } = await client.join(local)
  requests.length = 0
  for (const reader of [client, new RelayView(base)]) {
    for (const wrong of [
      { tip: position.local },
      { local: remote.tip },
      { source: base + '/' },
      { order: [] },
      { order: [0, 1] },
      { order: [0, 0, 1, 2, 4] },
      { order: [1, 0, 3] },
      { order: [0, '1'] },
      { order: [0, -1] },
      { extra: 1 },
    ])
      await assert.rejects(
        reader.refresh(next, { ...position, ...wrong }),
        /position|profile|match/,
      )
    await assert.rejects(reader.refresh(local, position), /position/)
    await assert.rejects(reader.refresh(next, false), /position/)
  }
  assert.deepEqual(requests, [])
})
test('an ordered prefix needs no extra state and later appends preserve the original checkpoint', async (t) => {
  const { base, remote, a, b } = await setup(t)
  const local = await replay([a, b])
  const { next, position } = await new RelayView(base).join(local)
  assert.equal(position, null)
  assert.deepEqual(ids(next), ids(remote))
  local.replace(next)
  const after = await new RelayView(base).refresh(local)
  assert.equal(after.tip, local.tip)
  assert.equal(after.position, null)
})
