// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Network } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { circles, previewCut } from '../protocol/reach.js'

function graph(n) {
  const net = new Network()
  for (let i = 0; i < n; i++) {
    net.people.set(String(i), { id: String(i) })
    net.edges.set(String(i), new Set())
  }
  return net
}
function attach(net, a, b) {
  net.edges.get(String(a)).add(String(b))
  net.edges.get(String(b)).add(String(a))
}
function reference(net, root, omit) {
  const queue = [[root]],
    result = new Map()
  for (const path of queue) {
    const last = path.at(-1)
    if (result.has(last) || net.blocked(root, last) || last === omit) continue
    result.set(last, path)
    for (const x of [...net.edges.get(last)].sort()) queue.push([...path, x])
  }
  return result
}
test('paths and required intermediaries agree with literal removal for every pair in varied graphs', () => {
  let seed = 1
  const next = () => (seed = (seed * 16807) % 2147483647)
  for (let k = 0; k < 24; k++) {
    const n = 4 + (next() % 11),
      net = graph(n)
    for (let i = 0; i < n; i++)
      for (let j = i + 1; j < n; j++) {
        if (next() % 7 < 2) attach(net, i, j)
        else if (next() % 13 === 0) net.blocks.add(i + '/' + j)
      }
    for (const a of net.people.keys()) {
      const base = reference(net, a)
      assert.deepEqual([...net.paths(a)], [...base])
      for (const b of net.people.keys()) {
        const path = base.get(b) ?? []
        const expected = path.slice(1, -1).filter((v) => !reference(net, a, v).has(b))
        assert.deepEqual(net.gateways(a, b), expected)
        assert.equal(net.paths(a).distance(b), path.length ? path.length - 1 : undefined)
      }
    }
  }
})

test('a deep chain is traversable without recursion or retaining all path prefixes', () => {
  const n = 25000
  const net = graph(n)
  for (let i = 1; i < n; i++) attach(net, i - 1, i)
  const end = String(n - 1)
  const paths = net.paths('0')
  assert.equal(paths.size, n)
  assert.equal(paths.get(end).length, n)
  assert.equal(net.gateways('0', end).length, n - 2)
  assert.equal(net.paths('0', '100').size, 100)
})

test('a cached path cannot survive a block, relink, graph replacement or shared-view mutation', async () => {
  const net = new Network()
  const [a, b, c] = await Promise.all([identity(), identity(), identity()])
  const send = async (who, body) => net.ingest(await net.make(who, body))
  for (const who of [a, b, c])
    await send(who, { type: 'profile', name: 'Name', box: who.box, bio: '' })
  const link = async (x, y) => {
    for (const [i, j] of [
      [x, y],
      [y, x],
    ])
      await send(i, { type: 'meet', to: j.id, epoch: net.epoch(i.id, j.id) })
  }
  await link(a, b)
  await link(b, c)
  const group = [a.id, b.id, c.id]
  assert.ok(net.canConverse(group))
  assert.ok(!net.canConverse([a.id, a.id]))
  net.paths(a.id).get(c.id).pop()
  assert.deepEqual(net.paths(a.id).get(c.id), group)
  assert.deepEqual(net.gateways(a.id, c.id), [b.id])
  const next = net.copy()
  await next.ingest(await next.make(c, { type: 'cut', to: a.id, block: true }))
  net.replace(next)
  assert.equal(net.canConverse(group), false)
  assert.deepEqual(net.gateways(a.id, c.id), [])
  await send(c, { type: 'cut', to: a.id, block: false })
  assert.ok(net.canConverse(group))
  await link(a, c)
  assert.deepEqual(net.gateways(a.id, c.id), [])
})

test('first-link alternatives and private cut previews match every simple graph on five people', () => {
  const pairs = []
  for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) pairs.push([i, j])
  for (let mask = 0; mask < 2 ** pairs.length; mask++) {
    const net = graph(5)
    pairs.forEach(([x, y], i) => {
      if (mask & (1 << i)) attach(net, x, y)
    })
    const root = '0'
    const summary = circles(net, root)
    const allowed = reference(net, root)
    const others = [...allowed.keys()].filter((k) => k !== root)
    assert.equal(summary.total, others.length)
    assert.deepEqual(summary.groups.flatMap((g) => g.members).sort(), others.slice().sort())
    const edges = pairs.filter(
      ([i, j], k) => mask & (1 << k) && allowed.has('' + i) && allowed.has('' + j),
    )
    assert.equal(summary.edges, edges.length)
    assert.equal(
      summary.triangles,
      edges.filter(([i, j]) => net.edges.get(root).has('' + i) && net.edges.get(root).has('' + j))
        .length,
    )
    const safe = new Set(others)
    for (const peer of net.edges.get(root)) {
      const changed = net.copy()
      changed.edges.get(peer).delete(root)
      changed.edges.get(root).delete(peer)
      const result = previewCut(net, root, peer, false)
      const reach = reference(changed, root)
      assert.deepEqual(result.path, reach.get(peer) ?? null)
      const lost = others.filter((id) => !reach.has(id))
      assert.deepEqual(result.lost, lost)
      for (const id of lost) safe.delete(id)
      assert.deepEqual(
        previewCut(net, root, peer, true).lost,
        others.filter((id) => !reference(net, root, peer).has(id)),
      )
    }
    assert.equal(summary.alternative, safe.size)
    assert.deepEqual([...net.paths(root)], [...allowed])
  }
})
test('a preview distinguishes blocking an intermediary, removing a link and reconnecting through someone else', () => {
  const net = graph(5)
  for (const [i, j] of [
    [0, 1],
    [0, 2],
    [1, 2],
    [1, 3],
    [3, 4],
  ])
    attach(net, i, j)
  const groups = [
    ['0', '1', '2'],
    ['0', '3'],
    ['0', '2'],
    ['1', '2'],
  ]
  assert.equal(circles(net, '0').alternative, 4)
  assert.deepEqual(net.gateways('0', '4'), ['1', '3'])
  const cut = previewCut(net, '0', '1', false, groups)
  assert.deepEqual(cut.path, ['0', '2', '1'])
  assert.equal(cut.mutual, true)
  assert.deepEqual(cut.closed, [])
  const blocked = previewCut(net, '0', '1', true, groups)
  assert.equal(blocked.mutual, false)
  assert.deepEqual(blocked.lost, ['1', '3', '4'])
  assert.deepEqual(blocked.closed, groups.slice(0, 2))
  const changed = net.copy()
  changed.edges.get('0').delete('1')
  changed.edges.get('1').delete('0')
  changed.blocks.add('0/1')
  assert.equal(circles(changed, '0').total, 1)
  const unblocked = previewCut(changed, '0', '1', false, groups)
  assert.deepEqual(unblocked.gained, ['1', '3', '4'])
  assert.deepEqual(unblocked.opened, groups.slice(0, 2))
  assert.equal(unblocked.mutual, true)
  changed.blocks.add('1/0')
  assert.equal(previewCut(changed, '0', '1', false).mutual, false)
})

test('a remaining path from the viewer need not keep a conversation open in both directions', () => {
  const net = graph(4)
  for (const [i, j] of [
    [0, 1],
    [0, 2],
    [2, 3],
    [3, 1],
  ])
    attach(net, i, j)
  net.blocks.add('1/2')
  const pair = ['0', '1']
  const next = previewCut(net, '0', '1', false, [pair])
  assert.deepEqual(next.path, ['0', '2', '3', '1'])
  assert.deepEqual(next.lost, [])
  assert.equal(next.mutual, false)
  assert.deepEqual(next.closed, [pair])
  assert.equal(net.canConverse(pair), true)
})
