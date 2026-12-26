// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { contentChannel, contentLabel } from '../protocol/content-channel.js'
import { frames, inventory, missing, knownIds, reconcile } from '../protocol/channel.js'
import { Network } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
class Fake extends EventTarget {
  bufferedAmount = 0
  readyState = 'open'
  send(data) {
    this.target.onmessage({ data: typeof data === 'string' ? data : Uint8Array.from(data).buffer })
  }
  close() {
    this.readyState = 'closed'
    this.dispatchEvent(new Event('close'))
  }
}
test('ordered, bounded data frames reassemble split UTF-8 and compressed transfers in sequence', async () => {
  const a = new Fake(),
    b = new Fake()
  a.target = b
  const out = frames(a, assert.fail, assert.fail)
  const { promise, resolve, reject } = Promise.withResolvers()
  const received = []
  frames(
    b,
    async (type, text) => {
      received.push([type, text])
      if (received.length === 3) resolve()
    },
    reject,
  )
  const mixed = '🖖un café. 电影'.repeat(5000)
  const inputs = [
    ['plain', '!!' + mixed],
    ['compressed', mixed],
    ['last', 'done'],
  ]
  await Promise.all(inputs.map(([kind, text]) => out.send(kind, text, kind === 'compressed')))
  await promise
  assert.deepEqual(received, inputs)
  out.close()
  await assert.rejects(out.send('closed', 'more'))
})
test('out of order, malformed and oversized frames close with no callback', () => {
  const header = { type: 'data', bytes: 10, gzip: false, v: 1 }
  for (const parts of [
    [{ ...header, bytes: 40 * 1024 * 1024 }],
    [header, header],
    [header, new ArrayBuffer(11)],
    [new ArrayBuffer(1)],
    [header, new ArrayBuffer(0)],
  ]) {
    const c = new Fake()
    let failed = false
    frames(c, assert.fail, () => {
      failed = true
    })
    for (const part of parts)
      c.onmessage({ data: part instanceof ArrayBuffer ? part : JSON.stringify(part) })
    assert.ok(failed)
    assert.equal(c.readyState, 'closed')
  }
})
test('only missing events travel, verification is atomic and a repeated update has no effect', async () => {
  const net = new Network(),
    a = await identity()
  await net.ingest(await net.make(a, { type: 'profile', name: 'Sam', bio: '', box: a.box }))
  const earlier = net.copy()
  for (const text of ['One', 'Two'])
    await net.ingest(await net.make(a, { type: 'post', text, topic: '', place: '' }))
  const data = missing(net, knownIds(inventory(earlier)))
  const { next, received } = await reconcile(earlier, data)
  assert.equal(received.length, 2)
  assert.equal(next.tip, net.tip)
  assert.equal(missing(next, knownIds(inventory(net))), null)
  assert.equal((await reconcile(next, data)).received.length, 0)
  const changed = JSON.parse(data)
  changed[1].body.text = 'Three'
  await assert.rejects(reconcile(earlier, JSON.stringify(changed)))
  assert.equal(earlier.events.size, 1)
  assert.throws(() => knownIds(JSON.stringify([a.id, a.id])))
})

function sockets() {
  const channel = () =>
    Object.assign(new Fake(), { label: contentLabel, ordered: true, protocol: '' })
  const left = channel(),
    right = channel()
  left.target = right
  right.target = left
  return { left, right, pc: { createDataChannel: () => left } }
}
test('an optional content stream handles misses and delivers each requested file once', async () => {
  const { left, right, pc } = sockets()
  const x = (await identity()).id,
    y = (await identity()).id
  const calls = []
  const { promise, resolve } = Promise.withResolvers()
  const text = 'A'.repeat(50000)
  const client = contentChannel(pc, {
    allowed: () => true,
    receive: (key, raw) => resolve({ key, raw }),
  })
  const server = contentChannel(pc, {
    allowed: () => true,
    provide: (key) => {
      calls.push(key)
      if (key === y) return text
    },
  })
  server.accept(right)
  client.request('bad')
  client.request(x)
  client.request(x)
  client.request(y)
  assert.deepEqual(await promise, { key: y, raw: text })
  assert.deepEqual(calls, [x, y])
  client.close()
  server.close()
  assert.equal(left.readyState, 'closed')
  assert.equal(right.readyState, 'closed')
})

test('a permission change during lookup or an invalid content frame closes only the optional channel', async () => {
  const { right, pc } = sockets()
  const { promise, resolve } = Promise.withResolvers()
  let allowed = true
  const service = contentChannel(pc, {
    allowed: () => allowed,
    provide: async () => {
      allowed = false
      return 'data'
    },
  })
  const sent = []
  right.send = (data) => sent.push(data)
  right.addEventListener('close', resolve)
  service.accept(right)
  contentChannel(pc, { allowed: () => true }).request((await identity()).id)
  await promise
  assert.deepEqual(sent, [])
  for (const meta of [
    { type: 'file', bytes: 12, gzip: false },
    { type: 'get', bytes: 43, gzip: true },
    { type: 'get', bytes: 44, gzip: false },
  ]) {
    const { right, pc } = sockets()
    contentChannel(pc, { allowed: () => true, provide: assert.fail }).accept(right)
    right.onmessage({ data: JSON.stringify({ v: 1, ...meta }) })
    assert.equal(right.readyState, 'closed')
  }
})
