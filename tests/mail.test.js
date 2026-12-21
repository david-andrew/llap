// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network, wireOf } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
import {
  prepareMail,
  openMail,
  messageKeyForSync,
  conversationId,
  roster,
  maxLetter,
} from '../protocol/mail.js'
import { pack, unpack, merge } from '../protocol/transfer.js'
import { prepareDelivery, openDelivery, deliveryPrefix } from '../protocol/delivery.js'

const send = async (net, key, body) => net.ingest(await net.make(key, body), true)
async function people() {
  const net = new Network()
  const members = await Promise.all(Array.from({ length: 4 }, () => identity()))
  const [a, b, c, d] = members
  for (const [i, who] of members.entries())
    await send(net, who, { type: 'profile', name: 'Profile ' + i, box: who.box, bio: '' })
  const link = async (x, y) => {
    for (const [one, two] of [
      [x, y],
      [y, x],
    ])
      await send(net, one, { type: 'meet', to: two.id, epoch: net.epoch(one.id, two.id) })
  }
  await link(a, b)
  await link(b, c)
  const device = async (owner) => {
    const child = await identity()
    const grant = await send(net, owner, grantDevice(child.id, child.box))
    return { ...child, id: owner.id, device: child.id, grant: grant.id }
  }
  const sendText = async (who, participants, data) =>
    send(net, who, await prepareMail(net, who, participants, data))
  return { a, b, c, d, device, link, net, sendText, group: [a.id, b.id, c.id] }
}
const note = { mode: 'message', text: 'Let’s talk about the garden.' }
test('a letter is one signed envelope for all participants and active devices', async () => {
  const { net, a, b, c, d, device, sendText, group } = await people()
  const phone = await device(a),
    desktop = await device(c)
  const letter = {
    mode: 'letter',
    text: '今'.repeat(maxLetter),
    group: 'Neighbors',
    subject: 'The long version',
  }
  const e = await sendText(phone, group, letter)
  assert.equal(e.body.box.keys.length, 5)
  assert.equal(conversationId(group), conversationId([...group].reverse()))
  assert.ok(Object.isFrozen(e.body.box.keys[0]) && Object.isFrozen(e.body.members))
  for (const word of [letter.subject, letter.group, '今', phone.boxKey])
    assert.ok(!JSON.stringify(e).includes(word))
  for (const key of [a, phone, b, c, desktop]) assert.deepEqual(await openMail(net, key, e), letter)
  await assert.rejects(openMail(net, d, e))
  await assert.rejects(send(net, a, e.body))
  const reply = { ...note, reply: e.id }
  const next = await sendText(desktop, group, reply)
  assert.deepEqual(await openMail(net, a, next), reply)
  const copy = await unpack(JSON.stringify(await pack(net, phone)))
  assert.deepEqual(await openMail(copy.net, b, copy.net.events.get(e.id)), letter)
})
test('a new device may receive a key for one prior letter, without future authority after revocation', async () => {
  const { net, a, b, device, sendText } = await people()
  const pair = [a.id, b.id]
  const first = await sendText(a, pair, note)
  const second = await sendText(a, pair, note)
  const phone = await device(b)
  await assert.rejects(openMail(net, phone, first))
  const old = await messageKeyForSync(net, b, first)
  assert.deepEqual(await openMail(net, phone, first, old), note)
  await assert.rejects(openMail(net, phone, second, old))
  const delivered = await sendText(a, pair, note)
  assert.deepEqual(await openMail(net, phone, delivered), note)
  const before = net.copy()
  const stale = await prepareMail(net, a, pair, note)
  await send(net, b, revokeDevice(net, phone.grant))
  await assert.rejects(send(net, a, stale))
  const later = await sendText(a, pair, note)
  assert.ok(!later.body.box.keys.find((row) => row.slot === phone.grant))
  await assert.rejects(openMail(net, phone, later))
  await assert.rejects(openMail(net, phone, delivered))
  assert.deepEqual(await openMail(net, b, later), note)
  const offline = await send(before, phone, await prepareMail(before, phone, pair, note))
  const merged = (await merge(net, before)).next
  assert.equal(merged.withdrawn.has(offline.id), true)
  await assert.rejects(openMail(merged, b, merged.events.get(offline.id)))
})
test('a blocked pair excludes a whole group, including previously readable letters', async () => {
  const { net, a, b, c, d, group, sendText } = await people()
  await assert.rejects(prepareMail(net, a, [a.id, d.id], note))
  await assert.rejects(prepareMail(net, d, group, note))
  const e = await sendText(b, group, note)
  const queued = await prepareMail(net, b, group, note)
  await send(net, a, { type: 'cut', to: c.id, block: true })
  assert.ok(net.canMessage(b.id, c.id) && net.canMessage(a.id, b.id))
  assert.ok(!net.canConverse(group))
  for (const key of [a, b, c]) await assert.rejects(openMail(net, key, e))
  await assert.rejects(send(net, b, queued))
  await assert.rejects(sendText(b, group, note))
  const direct = await sendText(b, [b.id, c.id], note)
  assert.deepEqual(await openMail(net, c, direct), note)
})
test('strict roster, payload and recipient checks bind a version to a particular conversation', async () => {
  const { net, a, b, c, d, group } = await people()
  assert.throws(() => roster([a.id, a.id]))
  assert.throws(() => roster([a.id]))
  assert.throws(() => roster([...group, ...group, ...group]))
  for (const data of [
    { ...note, mode: 'letter' },
    { ...note, extra: '' },
    { ...note, text: '' },
    { ...note, text: 'x'.repeat(2001) },
    { mode: 'letter', text: 'x'.repeat(maxLetter + 1), subject: 'a' },
    { ...note, group: 'name' },
  ])
    await assert.rejects(prepareMail(net, a, [a.id, b.id], data))
  const body = await prepareMail(net, a, group, note)
  await assert.rejects(send(net, a, { ...body, members: [...body.members].reverse() }))
  await assert.rejects(send(net, a, { ...body, members: [a.id, b.id].sort() }))
  await assert.rejects(send(net, a, { ...body, members: [b.id, c.id].sort() }))
  await assert.rejects(
    send(net, a, {
      ...body,
      box: {
        ...body.box,
        keys: [...body.box.keys, { slot: d.id, wrapped: body.box.keys[0].wrapped }].sort((a, b) =>
          a.slot < b.slot ? -1 : 1,
        ),
      },
    }),
  )
  const moved = await send(net, b, body)
  await assert.rejects(openMail(net, a, moved))
  const wire = wireOf(moved)
  await assert.rejects(net.ingest({ ...wire, body: { ...body, members: [a.id, b.id].sort() } }))
})

test('a carrier can move a group update without seeing names, link history or message text', async () => {
  const { net, a, b, c, d, device, sendText, group } = await people()
  const phone = await device(a),
    tablet = await device(c)
  const original = net.copy()
  const message = await sendText(phone, group, note)
  const delivery = await prepareDelivery(net, phone, group)
  assert.ok(delivery.startsWith(deliveryPrefix))
  for (const value of [
    a.id,
    phone.device,
    phone.grant,
    a.signKey,
    c.boxKey,
    'Profile 0',
    note.text,
    message.id,
  ])
    assert.ok(!delivery.includes(value))
  for (const who of [b, c, tablet]) {
    const remote = await openDelivery(original, who, delivery)
    assert.deepEqual(remote.members, group.slice().sort())
    assert.equal(remote.sender, a.id)
    assert.equal(remote.device, phone.device)
    const { next, records } = await merge(original, remote.net)
    assert.equal(records.length, 1)
    assert.deepEqual(await openMail(next, who, next.events.get(message.id)), note)
    assert.equal((await merge(next, remote.net)).records.length, 0)
  }
  for (const outsider of [a, phone, d]) await assert.rejects(openDelivery(net, outsider, delivery))
  const later = await device(b)
  await assert.rejects(openDelivery(net, later, delivery))
  await send(net, c, revokeDevice(net, tablet.grant))
  await assert.rejects(openDelivery(net, tablet, delivery))
  await send(net, a, revokeDevice(net, phone.grant))
  await assert.rejects(openDelivery(net, b, delivery))
  await assert.rejects(prepareDelivery(net, phone, group))
})
test('both sides require every path, and an altered or incomplete delivery leaves history alone', async () => {
  const { net, a, b, c, d, sendText, group } = await people()
  await sendText(a, group, note)
  const delivery = await prepareDelivery(net, a, group)
  const box = JSON.parse(delivery.slice(deliveryPrefix.length))
  const tip = net.tip
  for (const changed of [
    { ...box, unknown: true },
    { ...box, keys: box.keys.filter((k) => k.slot === b.id) },
    { ...box, cipher: (box.cipher[0] === 'A' ? 'B' : 'A') + box.cipher.slice(1) },
  ])
    await assert.rejects(openDelivery(net, b, deliveryPrefix + JSON.stringify(changed)))
  await assert.rejects(openDelivery(net, b, delivery.slice(0, -1)))
  await assert.rejects(prepareDelivery(net, a, [a.id, d.id]))
  assert.equal(net.tip, tip)
  await send(net, c, { type: 'cut', to: a.id, block: true })
  await assert.rejects(openDelivery(net, b, delivery))
  await assert.rejects(prepareDelivery(net, b, group))
  // The pair whose path remains can still exchange their own delivery.
  const pair = await prepareDelivery(net, a, [a.id, b.id])
  assert.equal((await openDelivery(net, b, pair)).net.tip, net.tip)
})
