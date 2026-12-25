// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { identity } from '../protocol/events.js'
import { Network, wireOf } from '../protocol/network.js'
import { merge, pack, unpack } from '../protocol/transfer.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
import { prepareMail, canOpen } from '../protocol/mail.js'

const past = Date.now() - 1e6
async function person(net, name) {
  const key = await identity()
  await net.ingest(await net.make(key, { type: 'profile', name, bio: '', box: key.box }, past))
  return key
}
const send = async (net, as, body, time) => net.ingest(await net.make(as, body, time), true)
async function link(net, a, b) {
  for (const [x, y] of [
    [a, b],
    [b, a],
  ])
    await net.ingest(await net.make(x, { type: 'meet', to: y.id, epoch: net.epoch(x.id, y.id) }, past))
}
async function replayed(events) {
  const net = new Network()
  for (const e of events) await net.replay(wireOf(e))
  return net
}
// Profiles first, then one person's records ahead of everyone else's.
function ahead(net, author) {
  const all = [...net.events.values()]
  const profile = (e) => e.body.type === 'profile'
  return [
    ...all.filter(profile),
    ...all.filter((e) => !profile(e) && e.author === author),
    ...all.filter((e) => !profile(e) && e.author !== author),
  ]
}
const sorted = (set) => [...set].sort()
const shown = (view, e) => view.shows(view.events.get(e.id))

test('a report counts the same whichever order its history was supplied in', async () => {
  const net = new Network()
  const viewer = await person(net, 'Viewer'),
    reporter = await person(net, 'Reporter'),
    subject = await person(net, 'Subject')
  await link(net, viewer, reporter)
  await link(net, viewer, subject)
  const report = await send(net, reporter, { type: 'report', to: subject.id, reason: 'Spam' })
  assert.equal(net.concerns(viewer.id, subject.id).total, 1)

  // The subject hands a newcomer the same records with the report first.
  const early = await replayed(ahead(net, reporter.id))
  assert.equal(early.events.size, net.events.size)
  assert.equal(early.archived.has(report.id), false)
  assert.equal(early.concerns(viewer.id, subject.id).total, 1)
  const file = await unpack(JSON.stringify(await pack(early, subject)))
  const { next } = await merge(new Network(), file.net)
  assert.equal(next.concerns(viewer.id, subject.id).total, 1)
  assert.deepEqual(sorted(next.archived), sorted(net.archived))

  // A new report still needs a path.
  const stranger = await person(net, 'Stranger')
  await assert.rejects(
    send(net, stranger, { type: 'report', to: subject.id, reason: 'Spam' }),
    /no longer connected/,
  )
})

test('replies, votes and messages follow the current graph on every copy', async () => {
  const net = new Network()
  const ana = await person(net, 'Ana'),
    ben = await person(net, 'Ben'),
    dee = await person(net, 'Dee'),
    cy = await person(net, 'Cy')
  // Ana and Ben reach each other only through Dee.
  await link(net, ana, dee)
  await link(net, dee, ben)
  const post = await send(net, ana, { type: 'post', text: 'Hello', topic: '', place: '' })
  const reply = await send(net, ben, { type: 'reply', parent: post.id, text: 'Hi' })
  const vote = await send(net, ben, { type: 'vote', parent: post.id, value: 1 })
  const mail = await send(
    net,
    ben,
    await prepareMail(net, ben, [ana.id, ben.id], { mode: 'message', text: 'hi' }),
  )
  // The same records with Dee's half of each link arriving last.
  const all = [...net.events.values()]
  const hers = (e) => e.author === dee.id && e.body.type !== 'profile'
  const early = await replayed([...all.filter((e) => !hers(e)), ...all.filter(hers)])
  for (const view of [net, early]) {
    assert.deepEqual(sorted(view.archived), [])
    assert.ok(shown(view, reply) && shown(view, vote))
    assert.ok(canOpen(view, ana, view.events.get(mail.id)))
  }
  // No path from Cy: a new reply is refused, a replayed one is kept but not shown.
  const outside = await net.make(cy, { type: 'reply', parent: post.id, text: 'Let me in' })
  await assert.rejects(net.ingest(outside, true), /unavailable/)
  const kept = await net.replay(outside)
  assert.equal(net.archived.has(kept.id), false)
  assert.equal(net.shows(kept), false)

  // Ana blocks Ben. Both copies stop showing what he wrote in her thread.
  const cut = await send(net, ana, { type: 'cut', to: ben.id, block: true })
  await early.replay(wireOf(cut))
  for (const view of [net, early]) {
    assert.equal(shown(view, reply) || shown(view, vote), false)
    assert.equal(canOpen(view, ana, view.events.get(mail.id)), false)
    assert.deepEqual(sorted(view.archived), [])
  }
  // A removed post closes its thread in either order.
  const other = await send(net, ana, { type: 'post', text: 'Again', topic: '', place: '' })
  await link(net, ana, cy)
  const answer = await net.make(cy, { type: 'reply', parent: other.id, text: 'Yes' })
  const remove = await net.make(ana, { type: 'remove', parent: other.id })
  const first = net.copy(),
    second = net.copy()
  await first.replay(answer)
  await first.replay(remove)
  await second.replay(remove)
  const late = await second.replay(answer)
  for (const view of [first, second]) {
    assert.equal(view.archived.has(late.id), false)
    assert.equal(shown(view, late), false)
  }
})

test('one envelope key on two signing streams leaves copies able to merge and agree', async () => {
  const net = new Network()
  const viewer = await person(net, 'Viewer'),
    sender = await person(net, 'Sender')
  await link(net, viewer, sender)
  const device = await identity()
  const grant = await send(net, sender, grantDevice(device.id, device.box))
  const second = { ...device, id: sender.id, device: device.id, grant: grant.id }
  const body = await prepareMail(net, sender, [viewer.id, sender.id], {
    mode: 'message',
    text: 'hi',
  })
  const one = net.copy(),
    two = net.copy()
  const first = await send(one, sender, body)
  const twin = await send(two, second, body)
  await send(two, viewer, { type: 'post', text: 'Unrelated', topic: '', place: '' })
  // A relay still refuses the second use.
  await assert.rejects(send(one.copy(), second, body), /already sent/)

  const merged = [(await merge(one, two)).next, (await merge(two, one)).next]
  const [keep, drop] = [first.id, twin.id].sort()
  for (const view of merged) {
    assert.equal(view.events.size, one.events.size + 2)
    assert.deepEqual(sorted(view.archived), [drop])
    assert.ok(canOpen(view, viewer, view.events.get(keep)))
    assert.equal(canOpen(view, viewer, view.events.get(drop)), false)
  }
  // Removing the device with nothing kept leaves the original stream's copy.
  for (const view of merged) {
    const wire = await view.make(sender, { ...revokeDevice(view, grant.id), keep: grant.id })
    await view.ingest(wire)
    assert.ok(view.withdrawn.has(twin.id))
    assert.deepEqual(sorted(view.archived), [])
    assert.ok(canOpen(view, viewer, view.events.get(first.id)))
  }
})
