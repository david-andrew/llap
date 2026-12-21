// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { separatePaths, reportPaths, reportOptions, reviewIndex } from '../protocol/review.js'

function graph(size, edges) {
  const net = new Network()
  for (let i = 0; i < size; i++) {
    net.people.set(i, { id: i })
    net.edges.set(i, new Set())
  }
  for (const [a, b] of edges) {
    net.edges.get(a).add(b)
    net.edges.get(b).add(a)
  }
  return net
}
function reaches(net, targets, without) {
  if (without.has(0)) return false
  const seen = new Set([0])
  for (const id of seen) {
    if (targets.includes(id)) return true
    for (const peer of net.edges.get(id))
      if (!without.has(peer) && !net.blocked(0, peer)) seen.add(peer)
  }
  return false
}
function validate(net, targets, { paths, cut, more }, omit) {
  const all = new Set([omit])
  for (const path of paths) {
    assert.equal(path[0], 0)
    assert.ok(targets.includes(path.at(-1)))
    for (let i = 1; i < path.length; i++) {
      const v = path[i]
      assert.ok(net.edges.get(path[i - 1]).has(v))
      assert.ok(!net.blocked(0, v))
      assert.ok(!all.has(v))
      all.add(v)
    }
  }
  if (more) {
    assert.equal(cut.length, 0)
    return
  }
  assert.equal(cut.length, paths.length)
  assert.equal(reaches(net, targets, new Set([omit, ...cut])), false)
}
test('two different first contacts can still depend on a single bridge', () => {
  const net = graph(9, [
    [0, 1],
    [0, 2],
    [1, 3],
    [2, 3],
    [3, 4],
    [3, 5],
    [5, 6],
    [0, 7],
    [7, 8],
  ])
  const reporters = [4, 5, 6, 8]
  const result = separatePaths(net, 0, reporters, { omit: 7 })
  assert.deepEqual(result.cut, [3])
  assert.equal(result.paths.length, 1)
  validate(net, reporters, result, 7)
  assert.equal(separatePaths(net, 0, reporters).paths.length, 2)
  assert.deepEqual(separatePaths(net, 0, [0]).paths, [])
  assert.deepEqual(separatePaths(net, 0, reporters, { omit: 0 }).paths, [])
  assert.throws(() => separatePaths(net, 0, [1], { limit: 0 }))
})
test('a previous path can be rerouted to make a second independent path', () => {
  const net = graph(5, [
    [0, 1],
    [0, 2],
    [1, 3],
    [2, 3],
    [1, 4],
  ])
  const reports = [3, 4]
  const result = separatePaths(net, 0, reports)
  assert.deepEqual(result.paths, [
    [0, 1, 4],
    [0, 2, 3],
  ])
  validate(net, reports, result)
  const one = separatePaths(net, 0, reports, { limit: 1 })
  assert.equal(one.more, true)
  assert.equal(one.paths.length, 1)
  validate(net, reports, one)
})
test('route and cut witnesses agree for every five-person undirected graph', () => {
  const links = []
  for (let a = 0; a < 5; a++) for (let b = a + 1; b < 5; b++) links.push([a, b])
  for (let mask = 0; mask < 1 << links.length; mask++) {
    const net = graph(
      5,
      links.filter((_, i) => mask & (1 << i)),
    )
    const people = [1, 2, 3, 4]
    for (let subset = 1; subset < 16; subset++) {
      const targets = people.filter((_, i) => subset & (1 << i))
      validate(net, targets, separatePaths(net, 0, targets))
    }
  }
})
test('reports respect blocks, withdrawals, viewer perspective and reason boundaries', async () => {
  const net = new Network()
  const [a, b, c, d, e] = await Promise.all(Array.from({ length: 5 }, identity))
  const send = async (who, body) => net.ingest(await net.make(who, body))
  for (const [i, me] of [a, b, c, d, e].entries())
    await send(me, { type: 'profile', name: 'Reader ' + i, bio: '', box: me.box })
  for (const [x, y] of [
    [a, b],
    [a, c],
    [b, d],
    [c, d],
    [d, e],
  ])
    for (const [p, q] of [
      [x, y],
      [y, x],
    ])
      await send(p, { type: 'meet', to: q.id, epoch: [] })
  const report = (author, reason = 'Spam') => send(author, { type: 'report', to: d.id, reason })
  const old = await report(b)
  await report(c, 'Harassment')
  await report(a)
  await report(e)
  const counts = () => reportPaths(net, a.id, d.id, 'Spam').paths.length
  assert.equal(counts(), 1)
  assert.equal(reviewIndex(net, a.id).get(d.id).length, 4)
  assert.equal(reportPaths(net, d.id, d.id, 'Spam').paths.length, 0)
  await report(c)
  assert.equal(counts(), 2)
  await report(b, null)
  assert.equal(counts(), 1)
  assert.ok(
    reviewIndex(net, a.id)
      .get(d.id)
      .every((r) => r.id !== old.id),
  )
  await send(c, { type: 'cut', to: a.id, block: true })
  assert.equal(counts(), 0)
  assert.ok(
    !reviewIndex(net, a.id)
      .get(d.id)
      ?.some((r) => r.author === c.id),
  )
})

test('every predicted introduction matches a fresh graph on all five-person networks and reporter sets', () => {
  const links = []
  for (let a = 0; a < 5; a++) for (let b = a + 1; b < 5; b++) links.push([a, b])
  let checks = 0
  for (let mask = 0; mask < 1 << links.length; mask++) {
    const edges = links.filter((_, i) => mask & (1 << i))
    const net = graph(5, edges)
    const visible = net.paths(0)
    if (!visible.has(4)) continue
    for (let group = 1; group < 8; group++) {
      const authors = [1, 2, 3].filter((i) => group & (1 << (i - 1)))
      net.reports = new Map(authors.map((author) => [author, { author, to: 4, reason: 'Spam' }]))
      const result = reportOptions(net, 0, 4, 'Spam')
      const before = reportPaths(net, 0, 4, 'Spam').paths
      assert.equal(result.paths.length, before.length)
      for (const meet of [1, 2, 3]) {
        const eligible = visible.has(meet) && !net.edges.get(0).has(meet)
        const fresh = graph(5, edges.concat([[0, meet]]))
        const after = separatePaths(fresh, 0, authors, { omit: 4 })
        const improves = eligible && after.paths.length > before.length
        assert.equal(
          result.candidates.some((row) => row.id === meet),
          improves,
        )
        const preview = reportOptions(net, 0, 4, 'Spam', { meet })
        if (improves) {
          assert.equal(preview.after.length, before.length + 1)
          validate(fresh, authors, { ...after, paths: preview.after }, 4)
        } else assert.equal(preview.after, null)
        checks++
      }
      assert.equal(net.edges.get(0).size, edges.filter(([a]) => a === 0).length)
    }
  }
  assert.ok(checks > 15000)
})
test('a first link can bypass the subject, but private previews exclude direct, blocked and unrelated people', () => {
  const net = graph(8, [
    [0, 1],
    [0, 2],
    [0, 3],
    [3, 4],
    [4, 5],
    [0, 6],
    [6, 7],
  ])
  net.reports = new Map([1, 2, 5, 7].map((author) => [author, { author, to: 3, reason: 'Spam' }]))
  net.blocks.add('7/0')
  const view = reportOptions(net, 0, 3, 'Spam', { meet: 4 })
  assert.equal(view.paths.length, 2)
  assert.deepEqual(view.candidates, [
    { id: 4, hops: 2, reporter: false },
    { id: 5, hops: 3, reporter: true },
  ])
  assert.ok(view.after.some((path) => path.join('/') === '0/4/5'))
  assert.deepEqual(reportOptions(net, 0, 3, 'Spam', { limit: 1 }).candidates, [])
  assert.equal(reportOptions(net, 0, 3, 'Spam', { limit: 1, meet: 5 }).after, null)
  assert.deepEqual(reportOptions(net, 0, 3, 'Harassment').candidates, [])
  assert.deepEqual(reportOptions(net, 3, 3, 'Spam').candidates, [])
  assert.deepEqual(reportOptions(net, 0, 7, 'Spam').candidates, [])
  assert.throws(() => reportOptions(net, 0, 3, 'Unknown'))
})
