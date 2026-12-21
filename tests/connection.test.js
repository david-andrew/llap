// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { answerRequest } from '../protocol/membership.js'
import {
  connectionCheck,
  connectionPaths,
  connectionPolicy,
  evaluateConnection,
} from '../protocol/connection.js'

async function network() {
  const net = new Network()
  const keys = await Promise.all(Array.from({ length: 7 }, identity))
  const ids = keys.map((k) => k.id)
  const now = Date.now(),
    day = 86400000
  const send = (i, body, days = 0) =>
    net.make(keys[i], body, now - days * day).then((w) => net.ingest(w))
  for (const [i, k] of keys.entries())
    await send(i, { type: 'profile', name: 'Person ' + i, box: k.box, bio: '' }, 120)
  const link = async (i, j, age = 0) => {
    for (const [a, b] of [
      [i, j],
      [j, i],
    ])
      await send(a, { type: 'meet', to: ids[b], epoch: net.epoch(ids[a], ids[b]) }, age)
  }
  await link(0, 1, 7)
  await link(0, 2, 8)
  await link(1, 3, 1)
  await link(2, 3, 2)
  await link(3, 4, 30)
  await link(4, 5, 12)
  await link(0, 5, 100)
  return { net, keys, ids, now, day, send, link }
}

test('a community chooses its own paths, excluding the starting key, outer profiles and aging links', async () => {
  const { net, keys, ids, now, day, link, send } = await network()
  const [root, b, c, bridge, d, target, other] = ids
  const policy = { root, minimum: 2, days: 30 }
  assert.equal(evaluateConnection(net, root, policy, now).reason, 'root')
  assert.equal(evaluateConnection(net, other, policy, now).reason, 'outside')
  const before = connectionPaths(net, root, target)
  assert.equal(before.hops, 1)
  assert.equal(before.paths.length, 2)
  assert.deepEqual(before.paths[0], [root, target])
  const one = connectionPaths(net, root, target, { limit: 1 })
  assert.ok(one.more && one.paths.length === 1)
  const current = connectionPaths(net, root, target, { since: now - 30 * day })
  assert.equal(current.qualifyingHops, 4)
  assert.equal(current.paths.length, 1)
  assert.deepEqual(current.paths[0].slice(-3), [bridge, d, target])
  assert.equal(evaluateConnection(net, target, policy, now).reason, 'shared')
  assert.equal(evaluateConnection(net, target, policy, now + 1).reason, 'older')
  assert.ok(net.canMessage(root, target))
  assert.ok(evaluateConnection(net, bridge, policy, now).allowed)
  await link(0, 5)
  assert.ok(evaluateConnection(net, target, policy, now).allowed)
  const prepared = connectionCheck('https://club.example', policy)
  const answer = await answerRequest(keys[5], prepared.request)
  await send(3, { type: 'cut', to: root, block: true })
  assert.equal((await prepared.check(answer, net)).reason, 'shared')
  await assert.rejects(prepared.check(answer, net))
  assert.equal(net.paths(root).has(bridge), false)
  assert.ok(net.paths(root).has(b) && net.paths(root).has(c))
})
test('the verifier binds the decision to its original policy and public origin', async () => {
  const { net, keys, ids } = await network()
  const settings = { root: ids[0], minimum: 2 }
  const verify = connectionCheck('https://club.example', settings)
  settings.root = ids[6]
  settings.minimum = 10
  assert.ok(Object.isFrozen(verify) && Object.isFrozen(verify.policy))
  const answer = await answerRequest(keys[5], verify.request)
  assert.deepEqual(Object.keys(verify.request).sort(), ['nonce', 'origin', 'until', 'v'])
  await assert.rejects(verify.check({ ...answer, root: ids[5] }, net))
  const attempts = await Promise.allSettled([verify.check(answer, net), verify.check(answer, net)])
  assert.equal(attempts.filter((r) => r.status === 'fulfilled' && r.value.allowed).length, 1)
  assert.equal(attempts.filter((r) => r.status === 'rejected').length, 1)
  for (const input of [
    {},
    { root: 'bad' },
    { ...settings, minimum: 0 },
    { ...settings, minimum: 17 },
    { ...settings, days: 0 },
    { ...settings, days: -1 },
    { ...settings, age: 4 },
  ])
    assert.throws(() => connectionPolicy(input))
})

// Count independently by enumerating every simple path and selecting the
// largest subset that shares neither an interior vertex nor an edge.
test('separate routes match exhaustive path packing on every five-vertex undirected graph', () => {
  const links = []
  for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) links.push([i, j])
  for (let mask = 0; mask < 1 << links.length; mask++) {
    const net = new Network()
    for (let i = 0; i < 5; i++) {
      net.people.set(i, { id: i })
      net.edges.set(i, new Set())
    }
    for (const [i, [u, v]] of links.entries())
      if (mask & (1 << i)) {
        net.edges.get(u).add(v)
        net.edges.get(v).add(u)
      }
    const all = []
    function search(v, bits) {
      if (v === 4) {
        all.push(bits & ~17)
        return
      }
      for (const w of net.edges.get(v)) if (!(bits & (1 << w))) search(w, bits | (1 << w))
    }
    search(0, 1)
    function pack(i, used) {
      if (i === all.length) return 0
      return Math.max(pack(i + 1, used), all[i] & used ? 0 : 1 + pack(i + 1, used | all[i]))
    }
    const expected = pack(0, 0)
    const { paths } = connectionPaths(net, 0, 4)
    assert.equal(paths.length, expected)
    const seen = new Set()
    for (const path of paths) {
      assert.equal(path[0], 0)
      assert.equal(path.at(-1), 4)
      for (let i = 1; i < path.length; i++) assert.ok(net.edges.get(path[i - 1]).has(path[i]))
      for (const v of path.slice(1, -1)) {
        assert.ok(!seen.has(v))
        seen.add(v)
      }
    }
  }
})
