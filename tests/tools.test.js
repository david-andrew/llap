// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network, wireOf } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
import { tools, toolbox, entryFor } from '../protocol/tools.js'

const list = {
  type: 'list',
  title: 'Bike clinic',
  purpose: 'What do you need or have to spare?',
  fields: [
    { label: 'Part', options: [] },
    { label: 'Offer or request', options: ['Offer', 'Request'] },
  ],
}
const values = ['Bell', 'Offer']
async function setup() {
  const net = new Network(),
    people = await Promise.all(Array.from({ length: 4 }, () => identity()))
  const id = (i) => people[i].id
  const send = async (i, body) => net.ingest(await net.make(people[i], body))
  const add = (i, raw) => send(i, tools.event(raw))
  const read = (i = 0, options) => toolbox(net, id(i), options)
  for (const [i, k] of people.entries())
    await send(i, { type: 'profile', name: 'Rider ' + i, bio: '', box: k.box })
  for (const [i, j] of [
    [0, 1],
    [1, 0],
    [0, 2],
    [2, 0],
  ])
    await send(i, { type: 'meet', to: id(j), epoch: [] })
  return { net, people, send, add, read, id }
}
test('tools accept a closed form description, reject extra behavior and keep contributions inside their list', async () => {
  const { id, read, add, send } = await setup()
  for (const data of [
    { ...list, script: 'ignored' },
    { ...list, fields: [] },
    { ...list, title: 'two\nlines' },
    { ...list, fields: [list.fields[0], list.fields[0]] },
    ...[['Only'], ['Same', 'Same'], ['', 'Two']].map((options) => ({
      ...list,
      fields: [{ label: 'Part', options }],
    })),
    { ...list, fields: [{ label: 'Part', options: [], url: 'https://example.org' }] },
  ])
    assert.throws(() => tools.event(data))
  const tool = (await add(1, list)).id
  const other = (await add(1, list)).id
  const entry = await send(2, entryFor(read(2), tool, values))
  await add(3, { type: 'entry', tool, answers: values, revision: 1 })
  const bad = { type: 'entry', tool, answers: ['Seat', 'Maybe'], revision: 2 }
  await add(2, bad)
  await add(2, { ...bad, answers: ['Seat'] })
  await send(2, {
    type: 'app',
    namespace: tools.namespace,
    data: '{"type":"entry","type":"close"}',
  })
  assert.throws(() => entryFor(read(2), tool, bad.answers))
  assert.equal(read(2).mine.get(tool).id, entry.id)
  assert.equal(read(3).lists.size, 0)
  assert.equal(read().lists.get(tool).entries.size, 1)
  assert.equal(read().lists.get(tool).entries.get(id(2)).id, entry.id)
  assert.equal(read().lists.get(other).entries.size, 0)
  assert.equal(read(0, { muted: new Set([id(2)]) }).lists.get(tool).entries.size, 0)
  assert.equal(read(0, { hidden: new Set([tool]) }).lists.size, 1)
})
test('an entry may arrive before its template, only its owner may close a list, and hiding an edit does not revive old answers', async () => {
  const { id, net, read, add, send } = await setup()
  const b = net.copy()
  const definition = await add(1, list)
  const tool = definition.id
  const first = await send(2, entryFor(read(2), tool, values))
  await b.ingest(wireOf(first))
  assert.equal(toolbox(b, id(0)).lists.size, 0)
  await b.ingest(wireOf(definition))
  assert.equal(toolbox(b, id(0)).lists.get(tool).entries.get(id(2)).id, first.id)
  const second = await send(2, entryFor(read(2), tool, ['Pump', 'Request']))
  await add(2, { type: 'close', tool })
  assert.equal(read().lists.get(tool).entries.get(id(2)).id, second.id)
  assert.equal(read(0, { hidden: new Set([second.id]) }).lists.get(tool).entries.size, 0)
  await add(1, { type: 'close', tool })
  assert.equal(read().lists.size, 0)
  assert.throws(() => entryFor(read(2), tool, values))
  await send(2, entryFor(read(2), tool, null))
  assert.equal(read(2).mine.get(tool).value.answers, null)
})
test('a contributor can still withdraw after blocking the creator, even if the old list returns', async () => {
  const { read, add, send, id } = await setup()
  const tool = (await add(1, list)).id
  await send(2, entryFor(read(2), tool, values))
  await send(2, { type: 'cut', to: id(1), block: true })
  assert.equal(read(2).lists.size, 0)
  assert.equal(read(0).lists.get(tool).entries.size, 0)
  assert.throws(() => entryFor(read(2), tool, values))
  await send(2, entryFor(read(2), tool, null))
  await send(2, { type: 'cut', to: id(1), block: false })
  assert.equal(read(2).lists.get(tool).entries.size, 0)
  await send(2, entryFor(read(2), tool, values))
  assert.equal(read(0).lists.get(tool).changes.get(id(2)).value.revision, 3)
})
test('concurrent edits converge across devices, with withdrawals winning ties and revoked changes excluded', async () => {
  const { read, net, add, send, people, id } = await setup()
  const key = await identity()
  const grant = await send(2, grantDevice(key.id, key.box))
  people.push({ ...key, id: id(2), device: key.id, grant: grant.id })
  const tool = (await add(1, list)).id
  await send(2, entryFor(read(2), tool, values))
  const b = net.copy()
  const before = net.copy()
  const index = read(2)
  const edit = await send(2, entryFor(index, tool, ['Pump', 'Request']))
  const removal = await send(4, entryFor(index, tool, null))
  await b.ingest(wireOf(removal))
  await b.ingest(wireOf(edit))
  for (const replica of [net, b]) {
    const l = toolbox(replica, id(0)).lists.get(tool)
    assert.equal(l.changes.get(id(2)).id, removal.id)
    assert.equal(l.entries.size, 0)
  }
  await send(2, revokeDevice(before, grant.id))
  assert.equal(read(0).lists.get(tool).entries.get(id(2)).id, edit.id)
})
