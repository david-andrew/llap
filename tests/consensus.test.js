// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network, wireOf } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { consensus, discussions, response } from '../protocol/consensus.js'

async function setup() {
  const net = new Network(),
    people = await Promise.all(Array.from({ length: 9 }, () => identity()))
  const id = (i) => people[i].id
  let time = Date.now() - 2000
  const send = async (i, body) => net.ingest(await net.make(people[i], body, time++))
  const add = (i, value) => send(i, consensus.event(value))
  const link = async (i, j) => {
    for (const [a, b] of [
      [i, j],
      [j, i],
    ])
      await send(a, { type: 'meet', to: id(b), epoch: net.epoch(id(a), id(b)) })
  }
  const read = (from = 0) => discussions(net, id(from))
  const cast = (i, point, position) =>
    send(i, response(read(i).points.get(point.id), id(i), position))
  for (const [i, key] of people.entries())
    await send(i, { type: 'profile', name: 'Person ' + i, bio: '', box: key.box })
  for (const [a, b] of [
    [0, 1],
    [0, 2],
    [0, 3],
    [3, 4],
    [3, 5],
    [3, 6],
    [6, 7],
  ])
    await link(a, b)
  return { net, id, send, add, link, read, cast }
}
const claim = { type: 'claim', text: 'The reading room closes at six.' }
const vote = (point, position, revision = 1) => ({
  type: 'stance',
  point: point.id,
  position,
  revision,
})
function result(view, e) {
  return view.summary(view.points.get(e.id))
}
test('a crowd behind a single first link has one bounded contribution and uncertainty stays visible', async () => {
  const { read, cast, add, id } = await setup()
  const root = await add(1, claim)
  for (const i of [4, 5, 6, 7]) await cast(i, root, 'agree')
  await cast(2, root, 'disagree')
  await cast(0, root, 'unsure')
  let score = result(read(), root)
  assert.equal(score.count, 6)
  assert.equal(score.mine, 'unsure')
  assert.equal(score.branches, 2)
  assert.equal(score.weight, 1.5)
  assert.equal(score.agreement, 1 / 3)
  assert.deepEqual(score.raw, { agree: 4, disagree: 1, unsure: 1 })
  assert.deepEqual(score.weighted, { agree: 0.5, disagree: 1, unsure: 0 })
  assert.ok(score.responses.some((r) => r.author === id(7) && r.strength === 0.25))
  await cast(3, root, 'unsure')
  score = result(read(), root)
  assert.equal(score.branches, 2)
  assert.equal(score.weight, 2)
  assert.equal(score.agreement, 1 / 6)
  assert.equal(score.weighted.unsure, 2 / 3)
  assert.notEqual(result(read(2), root).agreement, score.agreement)
})
test('stances are revisable and retractable, author votes and unrelated profiles are ignored', async () => {
  const { net, read, cast, add, send, id } = await setup()
  const root = await add(1, claim)
  await add(1, vote(root, 'agree'))
  await add(8, vote(root, 'agree'))
  await add(8, claim)
  assert.equal(read().roots.length, 1)
  assert.equal(result(read(), root).agreement, null)
  assert.throws(() => response(read().points.get(root.id), id(1), 'agree'))
  await cast(2, root, 'agree')
  await cast(2, root, 'disagree')
  await add(2, vote(root, 'unsure', 1))
  assert.deepEqual(result(read(), root).raw, { agree: 0, unsure: 0, disagree: 1 })
  await cast(2, root, null)
  assert.equal(result(read(), root).count, 0)
  await cast(2, root, 'agree')
  assert.equal(result(read(), root).agreement, 1)
  assert.equal(result(discussions(net, id(0), { muted: new Set([id(2)]) }), root).count, 0)
  await send(0, { type: 'cut', to: id(2), block: true })
  assert.equal(result(read(), root).count, 0)
})
test('each supporting point, objection and steelman has a separate score even after a retraction', async () => {
  const { read, send, add, cast, net, id } = await setup()
  const post = await send(2, { type: 'post', text: 'Hours?', topic: '', place: '' })
  const root = await add(1, { ...claim, target: post.id })
  const child = await add(2, {
    type: 'point',
    parent: root.id,
    relation: 'challenge',
    text: 'Except weekends.',
    source: 'The sign at the desk',
  })
  const sub = await add(3, {
    type: 'point',
    parent: child.id,
    relation: 'steelman',
    text: 'The sign says weekdays.',
  })
  await cast(3, child, 'agree')
  await cast(1, sub, 'disagree')
  await add(4, { type: 'withdraw', point: child.id })
  let view = read()
  assert.equal(view.attached.get(post.id)[0].descendants, 2)
  assert.equal(view.points.get(child.id).children[0].id, sub.id)
  assert.equal(result(view, root).agreement, null)
  assert.equal(result(view, child).agreement, 1)
  assert.equal(result(view, sub).agreement, 0)
  assert.equal(discussions(net, id(0), { hidden: new Set([post.id]) }).roots.length, 0)
  await add(2, { type: 'withdraw', point: child.id })
  view = read()
  assert.equal(view.points.get(child.id).withdrawn, true)
  assert.equal(result(view, child).agreement, null)
  assert.equal(result(view, sub).agreement, 0)
  await send(2, { type: 'remove', parent: post.id })
  assert.equal(read().points.size, 0)
})
test('a report review excludes responses through the subject and ends on withdrawal', async () => {
  const { net, id, read, send, cast, link, add } = await setup()
  const report = await send(1, { type: 'report', to: id(3), reason: 'Suspected bot' })
  await cast(2, report, 'unsure')
  await cast(4, report, 'agree')
  await cast(3, report, 'disagree')
  const rebuttal = await add(3, {
    type: 'point',
    parent: report.id,
    relation: 'challenge',
    text: 'I operate this profile myself.',
  })
  let view = read(),
    s = result(view, report)
  assert.equal(view.roots.length, 0)
  assert.equal(view.reports.get(id(1) + '/' + id(3)).id, report.id)
  assert.equal(s.excluded, 2)
  assert.deepEqual(s.weighted, { agree: 0, unsure: 1, disagree: 0 })
  assert.equal(view.points.get(rebuttal.id).subject, id(3))
  await link(0, 4)
  s = result(read(), report)
  assert.equal(s.excluded, 1)
  assert.equal(s.agreement, 0.5)
  assert.equal(net.reports.size, 1)
  assert.ok(net.canMessage(id(0), id(3)))
  await send(1, { type: 'report', to: id(3), reason: null })
  assert.equal(read().points.size, 0)
})
test('arrival order across authors does not change the tree or its responses', async () => {
  const { net, add, cast, read, id, send } = await setup()
  const other = net.copy()
  const root = await add(1, claim)
  const child = await add(2, {
    type: 'point',
    parent: root.id,
    relation: 'alternative',
    text: 'Check today’s notice.',
  })
  const stance = await cast(3, child, 'unsure')
  for (const e of [stance, child, root]) await other.ingest(wireOf(e))
  assert.deepEqual(result(discussions(other, id(0)), child), result(read(), child))
  await send(1, {
    type: 'app',
    namespace: consensus.namespace,
    data: '{"type":"claim","text":"early","text":"late"}',
  })
  await add(1, { ...claim, target: id(2) })
  assert.equal(read().roots.length, 1)
  assert.throws(() => consensus.event({ ...claim, extra: true }))
  assert.throws(() => consensus.event(vote(root, 'agree', 0)))
  assert.throws(() => consensus.event(vote(root, 'true')))
})

test('a proposed criterion is local to its target and the author cannot rate their own work', async () => {
  const { read, send, add, id, cast } = await setup()
  const version = await send(1, { type: 'app', namespace: 'example.translation', data: 'bonjour' })
  const axis = await add(2, {
    type: 'axis',
    target: version.id,
    text: 'Keeps the local expression',
  })
  const view = read()
  assert.equal(view.roots.length, 0)
  assert.equal(view.attached.get(version.id)[0].evaluated, id(1))
  assert.throws(() => response(view.points.get(axis.id), id(1), 'agree'))
  await add(1, vote(axis, 'agree'))
  await cast(2, axis, 'disagree')
  assert.deepEqual(result(read(), axis).raw, { agree: 0, disagree: 1, unsure: 0 })
})
