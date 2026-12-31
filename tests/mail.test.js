// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createDecipheriv, createHash } from 'node:crypto'
import { Network, wireOf } from '../protocol/network.js'
import {
  mailInboxAddresses,
  inboxAddresses,
  prepareMailInbox,
  receiveMailInbox,
  MissingBase,
} from '../protocol/device-inbox.js'
import { identity, encode, utf } from '../protocol/events.js'
import { sealEnvelope } from '../protocol/envelope.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
import {
  prepareMail,
  possibleMailControl,
  possibleReaction,
  messageReactions,
  stickerPixels,
  friendships,
  openMail,
  prepareFileMail,
  openFileMail,
  messageKeyForSync,
  conversationId,
  roster,
  maxLetter,
  maxAttachmentBytes,
  maxVoiceMs,
  recipientSlots,
} from '../protocol/mail.js'
import { pack, unpack, merge } from '../protocol/transfer.js'
import { prepareDelivery, openDelivery, deliveryPrefix } from '../protocol/delivery.js'
import { changesSize, prepareChanges, openChanges, changesPrefix } from '../protocol/delivery.js'
import { historyTips, ancestors, sharedHistory, maxTips } from '../protocol/changes.js'
import { receipts, receiptOwner, receiptLabel } from '../protocol/receipts.js'
import {
  audienceSlots,
  deviceDelta,
  activeDevices,
  deviceFingerprint,
} from '../protocol/audience.js'
import { meetingFingerprint, profileFingerprint } from '../protocol/words.js'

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
const encoded = (start, n = 32, end = []) => {
  const bytes = new Uint8Array(n)
  bytes.set(start)
  bytes.set(end, n - end.length)
  return encode(bytes)
}
const clip = {
  mode: 'voice',
  text: 'Meet us at the blue gate.',
  mime: 'audio/ogg',
  duration: maxVoiceMs,
  data: encoded([79, 103, 103, 83]),
}
const photo = {
  mode: 'photo',
  text: '',
  mime: 'image/jpeg',
  alt: 'A pair of painted gates',
  data: encoded([255, 216, 255], maxAttachmentBytes, [255, 217]),
}
test('a temporary file keeps the key inside the conversation and its bytes out of every log', async () => {
  const { net, a, b, c, d, group, device } = await people()
  const origin = 'https://relay.example'
  const payload = { ...photo, group: 'Walkers', text: 'Leaflet for tomorrow.' }
  const first = await prepareFileMail(net, a, group, payload, undefined, origin, 90)
  const second = await prepareFileMail(net, a, group, payload, undefined, origin, 90)
  assert.notEqual(first.upload.cipher, second.upload.cipher)
  const event = await send(net, a, first.body)
  const packet = JSON.stringify({ event: wireOf(event), ...first.upload })
  const metadata = await openMail(net, c, event)
  assert.equal(metadata.data, undefined)
  assert.ok(Object.isFrozen(metadata.file))
  assert.equal(metadata.file.days, 90)
  assert.equal(metadata.file.bytes, maxAttachmentBytes)
  assert.equal(metadata.alt, payload.alt)
  // Decode with the documented byte order and a separate Node cipher API.
  const service = createHash('sha256')
    .update('llap.media.service.v1\n' + origin)
    .digest('base64url')
  const aad = JSON.stringify({
    author: a.id,
    bytes: maxAttachmentBytes,
    days: 90,
    members: [...group].sort(),
    mime: payload.mime,
    service,
  })
  const decipher = createDecipheriv(
    'aes-256-gcm',
    Buffer.from(metadata.file.key, 'base64url'),
    Buffer.from(metadata.file.iv, 'base64url'),
  )
  const cipher = Buffer.from(first.upload.cipher, 'base64url')
  decipher.setAAD(Buffer.from('llap.media.v1\n' + aad))
  decipher.setAuthTag(cipher.subarray(-16))
  assert.equal(
    Buffer.concat([decipher.update(cipher.subarray(0, -16)), decipher.final()]).toString(
      'base64url',
    ),
    payload.data,
  )
  assert.ok(JSON.stringify(wireOf(event)).length < 3000)
  for (const secret of [
    metadata.file.key,
    metadata.file.service,
    origin,
    payload.data,
    payload.alt,
    payload.text,
    payload.mime,
  ])
    assert.ok(!packet.includes(secret))
  assert.deepEqual(Object.keys(first.upload).sort(), ['cipher', 'days'])
  let reads = 0
  const access = {
    origin,
    async readMedia(id) {
      reads++
      assert.equal(id, event.id)
      return first.upload.cipher
    },
  }
  const read = (who, service = access, key) => openFileMail(net, who, event, key, service)
  await assert.rejects(read(d))
  await assert.rejects(read(c, { ...access, origin: 'https://another.example' }))
  const phone = await device(b)
  await assert.rejects(read(phone))
  assert.equal(reads, 0)
  for (const person of [a, b, c]) assert.deepEqual(await read(person), payload)
  const retained = await messageKeyForSync(net, b, event)
  assert.deepEqual(await read(phone, access, retained), payload)
  await assert.rejects(read(b, { origin, readMedia: () => second.upload.cipher }))
  await assert.rejects(read(b, { origin, readMedia: () => first.upload.cipher.slice(40) }))
  await send(net, b, revokeDevice(net, phone.grant))
  await assert.rejects(read(phone, access, retained))
  assert.equal(reads, 4)
  await assert.rejects(
    read(b, {
      origin,
      async readMedia() {
        await send(net, c, { type: 'cut', to: a.id, block: true })
        return first.upload.cipher
      },
    }),
    /unavailable/,
  )
})
test('a temporary voice note needs a complete descriptor and the reviewed device list', async () => {
  const { net, a, b, device, group, sendText } = await people()
  const origin = 'https://relay.example'
  const make = (media, days = 1, slots) =>
    prepareFileMail(net, a, group, media, slots, origin, days)
  for (const days of [0, 366, 1.5, '90']) await assert.rejects(make(clip, days))
  for (const data of [note, { ...clip, mime: 'text/html' }, { ...clip, data: 'bogus' }])
    await assert.rejects(make(data))
  const before = audienceSlots(net, group)
  const phone = await device(b)
  await assert.rejects(make(clip, 30, before), /device list/)
  const { body, upload } = await make(clip, 30)
  const event = await send(net, a, body)
  const data = await openMail(net, b, event)
  await assert.rejects(make(data))
  for (const diff of [
    { v: 2 },
    { iv: a.id },
    { bytes: 11 },
    { days: -1 },
    { key: 'hidden' },
    { source: origin },
  ])
    await assert.rejects(sendText(b, group, { ...data, file: { ...data.file, ...diff } }))
  await assert.rejects(sendText(b, group, { ...data, data: clip.data }))
  const denied = new AbortController()
  denied.abort()
  let reads = 0
  const access = {
    origin,
    readMedia: () => {
      reads++
      return upload.cipher
    },
  }
  await assert.rejects(openFileMail(net, phone, event, null, access, denied.signal))
  assert.equal(reads, 0)
  assert.deepEqual(await openFileMail(net, phone, event, null, access), clip)
  const different = await sendText(b, group, data)
  await assert.rejects(openFileMail(net, a, different, null, access))
})
test('photos and short recordings share the same private roster and history controls as text', async () => {
  const { net, a, b, c, d, device, sendText, group } = await people()
  const sent = await sendText(c, group, { ...photo, group: 'Walkers' })
  const phone = await device(b)
  await assert.rejects(openMail(net, phone, sent))
  const key = await messageKeyForSync(net, b, sent)
  assert.deepEqual(await openMail(net, phone, sent, key), { ...photo, group: 'Walkers' })
  for (const data of [
    { ...clip, reply: sent.id },
    { ...clip, mime: 'audio/webm', data: encoded([26, 69, 223, 163]) },
    { ...clip, mime: 'audio/mp4', duration: 1, data: encoded([0, 0, 0, 32, 102, 116, 121, 112]) },
  ]) {
    const event = await sendText(phone, group, data)
    for (const secret of [data.text, data.mime, data.data, sent.id])
      assert.ok(!JSON.stringify(event.body).includes(secret))
    for (const who of [a, b, c, phone]) assert.deepEqual(await openMail(net, who, event), data)
    await assert.rejects(openMail(net, d, event))
  }
  for (const hidden of [photo.alt, photo.mime, photo.data, 'Walkers'])
    assert.ok(!JSON.stringify(sent.body).includes(hidden))
  const pair = await sendText(a, [a.id, c.id], clip)
  assert.deepEqual(await openMail(net, c, pair), clip)
  await assert.rejects(openMail(net, b, pair))
  await send(net, c, { type: 'cut', to: a.id, block: true })
  await assert.rejects(openMail(net, phone, sent, key))
  await assert.rejects(openMail(net, a, pair))
})
test('mail checks media fields before sealing and after opening independently encoded data', async () => {
  const { net, a, b, group } = await people()
  for (const data of [
    ...[-1, 0, 1.2, maxVoiceMs + 1].map((duration) => ({ ...clip, duration })),
    { ...clip, data: 'https://example.org/voice.ogg' },
    { ...clip, data: clip.data + '=' },
    { ...clip, data: encoded([79, 103, 103, 83], maxAttachmentBytes + 1) },
    { ...clip, data: encoded([79, 103, 103, 83], 11) },
    { ...clip, mime: 'audio/mp4' },
    { ...clip, mime: 'image/jpeg', data: photo.data },
    { ...clip, mime: 'audio/ogg;codecs=opus' },
    { ...clip, url: 'https://example.org' },
    { ...photo, alt: ' ' },
    { ...photo, alt: 'x'.repeat(201) },
    { ...photo, mime: 'image/svg+xml' },
    { ...photo, data: encoded([255, 216, 255]) },
    { ...photo, text: 'x'.repeat(2001) },
  ])
    await assert.rejects(prepareMail(net, a, group, data))
  const members = roster(group)
  const box = await sealEnvelope(
    { purpose: 'mail', author: a.id, members },
    recipientSlots(net, members),
    utf(JSON.stringify({ ...clip, mime: 'text/html' })),
  )
  const event = await send(net, a, { type: 'mail', members, box })
  await assert.rejects(openMail(net, b, event), /attachment/)
})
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

test('a compact encrypted update keeps independent local work and survives repeated delivery', async () => {
  const { net, a, b, c, d, device, group, sendText } = await people()
  const phone = await device(a),
    tablet = await device(c)
  for (let i = 0; i < 24; i++)
    await send(net, a, { type: 'post', text: 'In the archive ' + i, topic: 'News', place: '' })
  const previous = net.copy()
  const hints = new Map([b.id, c.id, tablet.grant].map((slot) => [slot, historyTips(previous)]))
  assert.equal(changesSize(net, phone, group, hints), null)
  const e = await sendText(phone, group, note)
  assert.deepEqual(changesSize(net, phone, group, hints), {
    count: 1,
    omitted: previous.events.size,
  })
  const code = await prepareChanges(net, phone, group, hints)
  const full = await prepareDelivery(net, phone, group)
  assert.ok(code.startsWith(changesPrefix))
  assert.ok(code.length < full.length / 2)
  for (const text of [note.text, 'In the archive', e.id, a.id, previous.tip])
    assert.ok(!code.includes(text))
  for (const who of [b, c, tablet]) {
    const local = previous.copy()
    const written = await send(local, who, {
      type: 'post',
      topic: 'Mine',
      place: '',
      text: 'Created offline',
    })
    const prior = local.tip
    const result = await openChanges(local, who, code)
    assert.equal(local.tip, prior)
    assert.equal(result.sender, a.id)
    assert.equal(result.slot, phone.grant)
    assert.deepEqual(result.members, group.slice().sort())
    assert.deepEqual(result.received, [e.id])
    assert.ok(result.next.events.has(written.id))
    assert.deepEqual(await openMail(result.next, who, result.next.events.get(e.id)), note)
    assert.ok(!ancestors(result.next, result.tips).has(written.id))
    assert.deepEqual(ancestors(result.next, result.tips), new Set(net.events.keys()))
    const second = await openChanges(result.next, who, code)
    assert.deepEqual(second.received, [])
    assert.equal(second.next.tip, result.next.tip)
  }
  for (const who of [a, phone, d]) await assert.rejects(openChanges(previous, who, code))
  await assert.rejects(openChanges(previous, b, full))
  await assert.rejects(openDelivery(previous, b, deliveryPrefix + code.slice(changesPrefix.length)))
})

test('one missing base, missing grant or membership change requires a fresh complete exchange', async () => {
  const { net, a, b, c, device, group, sendText } = await people()
  const phone = await device(a)
  const old = net.copy()
  const tablet = await device(c)
  const base = net.copy()
  const shared = historyTips(base)
  const hints = new Map([
    [b.id, shared],
    [c.id, shared],
  ])
  await sendText(phone, group, note)
  assert.equal(changesSize(net, phone, group, hints), null)
  await assert.rejects(prepareChanges(net, phone, group, hints), /full encrypted/)
  hints.set(tablet.grant, shared)
  const update = await prepareChanges(net, phone, group, hints)
  const other = old.tip
  await assert.rejects(openChanges(old, b, update), /full encrypted/)
  assert.equal(old.tip, other)
  const smaller = new Map(hints)
  smaller.set(b.id, historyTips(old))
  assert.deepEqual(changesSize(net, phone, group, smaller), { count: 2, omitted: old.events.size })
  const retired = base.copy()
  await send(retired, a, revokeDevice(retired, phone.grant))
  await assert.rejects(openChanges(retired, b, update))
  const without = base.copy()
  await send(without, c, revokeDevice(without, tablet.grant))
  await assert.rejects(openChanges(without, tablet, update))
  await assert.rejects(openChanges(without, b, update))
  const blocked = base.copy()
  await send(blocked, b, { type: 'cut', to: c.id, block: true })
  await assert.rejects(openChanges(blocked, b, update))
  await assert.rejects(prepareChanges(blocked, b, group, hints))
})

test('a stale receiver never installs a partial update or treats a hint as authority', async () => {
  const { net, a, b, sendText } = await people()
  const group = [a.id, b.id]
  const old = net.copy()
  await send(net, a, { type: 'post', topic: 'News', place: '', text: 'previous' })
  const previous = net.copy()
  const hints = new Map([[b.id, historyTips(net)]])
  await sendText(a, group, note)
  const code = await prepareChanges(net, a, group, hints)
  const prior = old.tip
  await assert.rejects(openChanges(old, b, code), /full encrypted/)
  assert.equal(old.tip, prior)
  const box = JSON.parse(code.slice(changesPrefix.length))
  box.cipher = (box.cipher[0] === 'X' ? 'Y' : 'X') + box.cipher.slice(1)
  await assert.rejects(openChanges(previous, b, changesPrefix + JSON.stringify(box)))
  const updated = await openChanges(previous, b, code)
  assert.equal(updated.next.tip, net.tip)
  hints.set(b.id, [b.id])
  assert.equal(changesSize(net, a, group, hints), null)
  hints.set(b.id, [...historyTips(net), ...historyTips(net)])
  assert.equal(changesSize(net, a, group, hints), null)
})

test('history tips cover only predecessors, converge across order and obey the hint bound', async () => {
  const { net, a, b, device, sendText, group } = await people()
  const phone = await device(b)
  const e = await sendText(phone, group, note)
  await send(net, a, { type: 'post', topic: 'Hello', text: 'one', place: '' })
  const all = historyTips(net)
  assert.deepEqual(historyTips(net, [...net.events.keys()].reverse()), all)
  assert.deepEqual(ancestors(net, all), new Set(net.events.keys()))
  const own = ancestors(net, [e.id])
  assert.ok(own.has(phone.grant))
  assert.ok(!own.has(net.heads.get(a.id)))
  assert.ok([...own].every((id) => net.events.get(id).author === b.id))
  assert.equal(ancestors(net, [e.id, e.id]), null)
  const hints = new Map([
    [a.id, all],
    [b.id, [e.id]],
  ])
  assert.deepEqual(sharedHistory(net, [a.id, b.id], hints).omitted, own)
  assert.equal(sharedHistory(net, [], hints), null)
  for (let i = 0; i <= maxTips; i++) {
    const x = await identity()
    await send(net, x, { type: 'profile', name: 'Test', bio: '', box: x.box })
  }
  assert.equal(historyTips(net).length, maxTips)
  assert.ok(ancestors(net, historyTips(net)).size < net.events.size)
})

test('a reviewed message audience cannot expand or shrink silently across a device change', async () => {
  const { net, a, b, c, group, device } = await people()
  const baseline = audienceSlots(net, group)
  assert.deepEqual(baseline, group.slice().sort())
  assert.ok(Object.isFrozen(baseline))
  const first = await prepareMail(net, a, group, note, baseline)
  const tablet = await device(c)
  const initial = first.box.keys.map((k) => k.slot)
  const expanded = deviceDelta(net, group, initial)
  assert.equal(expanded.devices.length, 4)
  assert.equal(expanded.added.length, 1)
  assert.equal(expanded.added[0].owner, c.id)
  assert.equal(expanded.added[0].slot, tablet.grant)
  assert.deepEqual(expanded.removed, [])
  await assert.rejects(prepareMail(net, a, group, note, baseline), /device list changed/)
  const next = await prepareMail(net, a, group, note, expanded.slots)
  assert.deepEqual(
    next.box.keys.map((k) => k.slot),
    expanded.slots,
  )
  await send(net, c, revokeDevice(net, tablet.grant))
  const reduced = deviceDelta(net, group, expanded.slots)
  assert.equal(reduced.added.length, 0)
  assert.deepEqual(reduced.removed, [tablet.grant])
  assert.deepEqual(reduced.slots, baseline)
  await assert.rejects(prepareMail(net, a, group, note, expanded.slots), /device list changed/)
  await send(net, b, { type: 'cut', to: a.id, block: true })
  await assert.rejects(prepareMail(net, a, group, note, baseline), /path/)
})

test('device words identify an active key pair independently of display name, meeting and personal words', async () => {
  const { net, a, b, device } = await people()
  const tablet = await device(a)
  const original = await deviceFingerprint(net, a.id, a.id)
  const extra = await deviceFingerprint(net, a.id, tablet.grant)
  assert.notDeepEqual(original, extra)
  assert.notDeepEqual(extra, await profileFingerprint(tablet.device))
  assert.notDeepEqual(original, await profileFingerprint(a.id))
  assert.notDeepEqual(extra, await meetingFingerprint(a.id, b.id))
  assert.deepEqual(extra, await deviceFingerprint(net.copy(), a.id, tablet.grant))
  const slots = activeDevices(net, a.id)
  assert.equal(slots.length, 2)
  assert.equal(slots[0].since, null)
  assert.equal(slots[1].box, tablet.box)
  await assert.rejects(deviceFingerprint(net, b.id, tablet.grant))
  await send(net, a, { type: 'profile', name: 'Another display name', bio: '', box: a.box })
  assert.deepEqual(original, await deviceFingerprint(net, a.id, a.id))
  assert.deepEqual(extra, await deviceFingerprint(net, a.id, tablet.grant))
  await send(net, a, revokeDevice(net, tablet.grant))
  await assert.rejects(deviceFingerprint(net, a.id, tablet.grant))
  assert.deepEqual(activeDevices(net, a.id), [slots[0]])
})

function dataChannel(overrides = {}) {
  return {
    label: receiptLabel,
    ordered: true,
    negotiated: false,
    protocol: '',
    bufferedAmount: 0,
    readyState: 'open',
    sent: [],
    send(value) {
      this.sent.push(value)
    },
    close() {
      this.readyState = 'closed'
      this.onclose?.()
    },
    ...overrides,
  }
}

test('save confirmations need the actual sending and receiving keys and a current group', async () => {
  const { a, b, c, d, device, net, sendText, group } = await people()
  const from = await device(a)
  const to = await device(b)
  const e = await sendText(from, group, note)
  const check = (sender, target) => receiptOwner(net, e.id, sender, target)
  assert.equal(check(from.grant, b.id), b.id)
  assert.equal(check(from.grant, to.grant), b.id)
  assert.equal(check(from.grant, c.id), c.id)
  for (const [x, y] of [
    [a.id, b.id],
    [from.grant, a.id],
    [from.grant, from.grant],
    [from.grant, d.id],
    [to.grant, from.grant],
  ])
    assert.equal(check(x, y), undefined)
  const late = await device(b)
  assert.equal(check(from.grant, late.grant), undefined)
  await send(net, b, revokeDevice(net, to.grant))
  assert.equal(check(from.grant, to.grant), undefined)
  assert.equal(check(from.grant, b.id), b.id)
  await send(net, b, { type: 'cut', to: c.id, block: true })
  assert.ok(net.canMessage(a.id, b.id))
  assert.equal(check(from.grant, b.id), undefined)
})

test('a receipt discloses only an ID after consent and is bound to this exchange', async () => {
  const { a, b, c, net, sendText, group } = await people()
  const e = await sendText(a, group, note)
  const other = await sendText(c, group, note)
  const post = await send(net, b, { type: 'post', text: 'A post', topic: '', place: '' })
  const channel = dataChannel({ readyState: 'connecting' })
  let consent = false,
    opens = 0,
    active = true
  const got = []
  const pc = {
    createDataChannel(label, opts) {
      opens++
      assert.equal(label, receiptLabel)
      assert.deepEqual(opts, { ordered: true })
      return channel
    },
  }
  const opts = {
    network: () => (active ? net : null),
    share: () => consent,
    confirmed: (id, owner) => got.push([id, owner]),
  }
  const sender = receipts(pc, { ...opts, local: a.id, remote: b.id })
  const receiver = receipts(pc, { ...opts, local: b.id, remote: a.id })
  receiver.saved([e.id])
  assert.equal(opens, 0)
  consent = true
  receiver.saved([other.id, post.id])
  assert.equal(opens, 0)
  receiver.saved([e.id])
  assert.equal(opens, 1)
  assert.deepEqual(channel.sent, [])
  consent = false
  channel.readyState = 'open'
  channel.onopen()
  assert.deepEqual(channel.sent, [])
  consent = true
  receiver.saved([post.id, other.id, e.id, e.id])
  assert.deepEqual(channel.sent, [e.id])
  const source = dataChannel()
  sender.accept(source)
  source.onmessage({ data: e.id })
  assert.deepEqual(got, [])
  sender.offer(e)
  sender.offer(other)
  source.onmessage({ data: other.id })
  source.onmessage({ data: e.id })
  source.onmessage({ data: e.id })
  assert.deepEqual(got, [[e.id, b.id]])
  const late = await sendText(a, group, note)
  sender.offer(late)
  active = false
  source.onmessage({ data: late.id })
  receiver.saved([late.id])
  assert.equal(got.length, 1)
  assert.equal(channel.sent.length, 1)
  receiver.close()
  sender.close()
  assert.equal(source.readyState, 'closed')
  assert.equal(channel.readyState, 'closed')
})

test('unavailable, unexpected or busy receipt streams never require a public fallback', async () => {
  const { a, b, net, sendText, group } = await people()
  const e = await sendText(a, group, note)
  const options = {
    local: b.id,
    remote: a.id,
    network: () => net,
    share: () => true,
    confirmed: () => assert.fail(),
  }
  const unavailable = receipts(
    {
      createDataChannel() {
        throw Error('Unsupported')
      },
    },
    options,
  )
  assert.doesNotThrow(() => unavailable.saved([e.id]))
  const busy = dataChannel({ bufferedAmount: 999999 })
  const peer = receipts({ createDataChannel: () => busy }, options)
  peer.saved([e.id])
  assert.equal(busy.sent.length, 0)
  for (const overrides of [
    { label: 'different' },
    { ordered: false },
    { negotiated: true },
    { maxRetransmits: 3 },
    { protocol: 'other' },
    { maxPacketLifeTime: 999 },
  ]) {
    const extra = dataChannel(overrides)
    peer.accept(extra)
    assert.equal(extra.readyState, 'closed')
  }
  const first = dataChannel(),
    second = dataChannel()
  peer.accept(first)
  peer.accept(second)
  assert.equal(second.readyState, 'closed')
  first.onmessage({ data: 'Bad receipt' })
  assert.equal(first.readyState, 'closed')
  peer.close()
})

test('only the newest 64 recent offers and saves per peer are retained', async () => {
  const { a, b, net, sendText, group } = await people()
  const history = []
  for (let i = 0; i < 70; i++) history.push(await sendText(a, group, note))
  const senderChannel = dataChannel()
  const receiverChannel = dataChannel({ readyState: 'connecting' })
  let received = []
  const config = { network: () => net, share: () => true, confirmed: (key) => received.push(key) }
  const sender = receipts({}, { ...config, local: a.id, remote: b.id })
  sender.accept(senderChannel)
  const peer = receipts(
    { createDataChannel: () => receiverChannel },
    { ...config, local: b.id, remote: a.id },
  )
  for (const e of history) sender.offer(e)
  peer.saved(history.slice(0, 67).map((e) => e.id))
  peer.saved(history.slice(67).map((e) => e.id))
  receiverChannel.readyState = 'open'
  receiverChannel.onopen()
  const recent = history.slice(-64).map((e) => e.id)
  assert.deepEqual(receiverChannel.sent, recent)
  for (const e of history) senderChannel.onmessage({ data: e.id })
  assert.deepEqual(received, recent)
  sender.close()
  peer.close()
})

test('an encrypted mailbox holds successive sends while the other person is away', async () => {
  const { net, a, b, c, d, sendText, group } = await people()
  const before = net.copy()
  const url = 'https://test.example/box'
  const ab = await mailInboxAddresses(net, a, b.id, url)
  const ba = await mailInboxAddresses(net, b, a.id, url)
  assert.equal(ab.inbound, ba.outbound)
  assert.equal(ab.outbound, ba.inbound)
  assert.notEqual(ab.inbound, ab.outbound)
  await assert.rejects(mailInboxAddresses(net, a, d.id, url))
  await assert.rejects(mailInboxAddresses(net, a, a.id, url))
  await assert.rejects(inboxAddresses(net, a, b.id, url))
  const first = await sendText(a, [a.id, b.id], note)
  const second = await sendText(a, group, { ...note, text: 'Second' })
  const later = await send(net, a, { type: 'post', text: 'Not included', place: '', topic: '' })
  const packet = await prepareMailInbox(net, a, b.id, second.id, historyTips(before))
  assert.equal(packet.count, 2)
  const raw = Buffer.from(packet.data)
  for (const key of [a.id, b.id, first.id, packet.receipt, note.text]) assert.ok(!raw.includes(key))
  const opened = await receiveMailInbox(before, b, a.id, packet.data)
  assert.deepEqual(opened.received, [first.id, second.id])
  assert.ok(!opened.next.events.has(later.id))
  assert.equal(opened.receipt, packet.receipt)
  assert.deepEqual((await receiveMailInbox(opened.next, b, a.id, packet.data)).received, [])
  await assert.rejects(receiveMailInbox(before, c, a.id, packet.data))
  await assert.rejects(prepareMailInbox(net, a, c.id, first.id))
  const third = await sendText(a, group, note)
  const small = await prepareMailInbox(net, a, b.id, third.id, packet.tips)
  await assert.rejects(receiveMailInbox(before, b, a.id, small.data), MissingBase)
  assert.deepEqual((await receiveMailInbox(opened.next, b, a.id, small.data)).received, [
    later.id,
    third.id,
  ])
  await send(net, b, { type: 'cut', to: a.id, block: true })
  await assert.rejects(receiveMailInbox(net, b, a.id, small.data))
  await assert.rejects(prepareMailInbox(net, a, b.id, third.id))
})

test('group inboxes bind both devices and exclude retired grants and private sync', async () => {
  const { net, a, b, c, sendText, group, device } = await people()
  const phone = await device(a),
    laptop = await device(b)
  const message = await sendText(phone, group, note)
  const packet = await prepareMailInbox(net, phone, laptop.grant, message.id)
  const received = await receiveMailInbox(net, laptop, phone.grant, packet.data)
  assert.equal(received.message, message.id)
  await assert.rejects(receiveMailInbox(net, b, phone.grant, packet.data))
  await assert.rejects(receiveMailInbox(net, laptop, a.id, packet.data))
  await assert.rejects(prepareMailInbox(net, a, laptop.grant, message.id))
  await assert.rejects(prepareMailInbox(net, phone, a.id, message.id))
  const other = await prepareMailInbox(net, phone, c.id, message.id)
  await send(net, b, revokeDevice(net, laptop.grant))
  await assert.rejects(receiveMailInbox(net, laptop, phone.grant, packet.data))
  await assert.rejects(prepareMailInbox(net, phone, laptop.grant, message.id))
  await send(net, a, revokeDevice(net, phone.grant))
  await assert.rejects(receiveMailInbox(net, c, phone.grant, other.data))
})

test('reactions encrypt the target and choice and use the same size for removal', async () => {
  const { net, a, b, c, group, sendText } = await people()
  const target = await sendText(a, group, note)
  for (const emoji of ['❤️', '🖖', null]) {
    const payload = { mode: 'reaction', target: target.id, emoji }
    const e = await sendText(b, group, payload)
    assert.equal(e.body.box.cipher.length, 192)
    assert.ok(!JSON.stringify(e.body).includes(target.id))
    assert.deepEqual(await openMail(net, c, e), payload)
  }
  const good = { mode: 'reaction', target: target.id, emoji: '👍' }
  await assert.rejects(() => sendText(a, [a.id, b.id], good))
  for (const invalid of [
    { emoji: 'text' },
    { emoji: '👍👍' },
    { emoji: '' },
    { group: 'Title' },
    { target: b.id },
    { reply: target.id },
  ])
    await assert.rejects(() => sendText(a, group, { ...good, ...invalid }))
})

test('seen receipts cover exact incoming IDs in one conversation, padded in batches', async () => {
  const { net, a, b, c, group, sendText } = await people()
  const ids = []
  for (let i = 0; i < 41; i++) ids.push((await sendText(a, group, note)).id)
  ids.sort()
  for (const [n, bytes] of [
    [1, 128],
    [2, 128],
    [3, 512],
    [10, 512],
    [11, 2048],
    [40, 2048],
  ]) {
    const value = { mode: 'seen', targets: ids.slice(0, n) }
    const e = await sendText(b, group, value)
    assert.ok(possibleMailControl(e))
    assert.equal(e.body.box.cipher.length, Math.ceil(((bytes + 16) * 4) / 3))
    assert.ok(!JSON.stringify(e.body).includes(ids[0]))
    const opened = await openMail(net, c, e)
    assert.deepEqual(opened, value)
    assert.ok(Object.isFrozen(opened.targets))
  }
  for (const targets of [[], ids, [ids[0], ids[0]], [ids[2], ids[1]], [b.id], ['bad']])
    await assert.rejects(() => sendText(b, group, { mode: 'seen', targets }))
  const payload = { mode: 'seen', targets: ids.slice(0, 1) }
  await assert.rejects(() => sendText(a, group, payload))
  await assert.rejects(() => sendText(b, [a.id, b.id], payload))
  await assert.rejects(() => sendText(b, group, { ...payload, reply: ids[0] }))
})

test('private recognition uses an exact pair without changing the graph and ends win', async () => {
  const { net, a, b, c, group, sendText } = await people()
  const pair = [a.id, c.id]
  const ask = { mode: 'friend', action: 'ask', epoch: [] }
  await assert.rejects(prepareMail(net, a, group, ask))
  const request = await sendText(a, pair, ask)
  const accept = { mode: 'friend', action: 'accept', target: request.id }
  await assert.rejects(prepareMail(net, a, pair, accept))
  await assert.rejects(prepareMail(net, b, [a.id, b.id], accept))
  const yes = await sendText(c, pair, accept)
  const controls = new Map()
  async function read(event) {
    assert.ok(possibleMailControl(event))
    controls.set(event.id, await openMail(net, a, event))
    return friendships(net, a.id, controls).get(c.id)
  }
  assert.equal(await read(yes), undefined)
  assert.equal((await read(request)).accepted, true)
  assert.equal(net.paths(a.id).distance(c.id), 2)
  const end = await sendText(c, pair, { mode: 'friend', action: 'end', targets: [request.id] })
  assert.equal(await read(end), undefined)
  assert.equal(await read(await sendText(c, pair, accept)), undefined)
  const again = await sendText(a, pair, ask)
  assert.equal((await read(again)).accepted, false)
  await send(net, c, { type: 'cut', to: a.id, block: true })
  await send(net, c, { type: 'cut', to: a.id, block: false })
  assert.equal(friendships(net, a.id, controls).size, 0)
  await assert.rejects(prepareMail(net, a, pair, ask))
})

test('each choice counts each profile once across devices, old readers and out-of-order delivery', async () => {
  const { net, a, b, c, group, device, sendText } = await people()
  const phone = await device(a)
  const target = (await sendText(c, group, note)).id
  const opened = new Map()
  const react = async (who, emoji, active) => {
    const body = { mode: 'reaction', target, emoji, ...(active === undefined ? {} : { active }) }
    const e = await sendText(who, group, body)
    assert.ok(possibleReaction(e) && possibleMailControl(e))
    if (active !== undefined) assert.equal(e.body.box.cipher.length, 704)
    opened.set(e.id, await openMail(net, b, e))
  }
  const state = () =>
    messageReactions(net, b.id, new Map([...opened].reverse())).reactions.get(target)
  await react(a, '👍')
  await react(a, '❤️')
  await react(phone, '🧑🏿‍🚀', true)
  await react(a, '🧑🏿‍🚀', true)
  await react(b, '🧑🏿‍🚀', true)
  assert.equal(state().size, 2)
  assert.deepEqual(state().get('e:🧑🏿‍🚀').authors, new Set([a.id, b.id]))
  await react(a, '🧑🏿‍🚀', false)
  assert.deepEqual(state().get('e:🧑🏿‍🚀').authors, new Set([b.id]))
  assert.ok(state().get('e:❤️').authors.has(a.id))
  await react(a, null)
  assert.equal(state().size, 1)
  for (const emoji of ['', ' \n', 'a'.repeat(33), '\u202ebad', '\u200d', ' trim', 'e\u0301'])
    await assert.rejects(react(a, emoji, true))
  await assert.rejects(react(a, '👍', 1))
})

test('a sticker is delivered once, scoped to one roster and reusable until its last active use', async () => {
  const { net, a, b, c, group, sendText } = await people()
  const pair = [a.id, b.id]
  const target = (await sendText(a, group, note)).id
  const another = (await sendText(b, group, note)).id
  const outside = (await sendText(b, pair, note)).id
  const pixels = async (n) =>
    encode(
      new Uint8Array(
        await new Response(
          new Blob([new Uint8Array(n)]).stream().pipeThrough(new CompressionStream('gzip')),
        ).arrayBuffer(),
      ),
    )
  const sticker = { name: 'Wave', edge: 16, frames: 2, ms: 300, pixels: await pixels(2048) }
  const body = { mode: 'reaction', target, sticker, active: true }
  const source = await sendText(a, group, body)
  assert.ok(possibleMailControl(source))
  assert.ok(!JSON.stringify(source.body).includes(sticker.pixels))
  const opened = await openMail(net, b, source)
  assert.equal((await stickerPixels(opened.sticker)).length, 2048)
  assert.ok(Object.isFrozen(opened.sticker))
  const reuse = { ...body, target: another, sticker: source.id }
  const event = await sendText(b, group, reuse)
  const controls = new Map([[event.id, await openMail(net, c, event)]])
  const state = () => messageReactions(net, c.id, controls)
  assert.equal(state().reactions.size, 0)
  controls.set(source.id, opened)
  assert.equal(state().reactions.size, 2)
  assert.equal(state().palettes.size, 1)
  assert.equal(state().palettes.get(conversationId(group)).size, 1)
  await assert.rejects(sendText(b, pair, { ...reuse, target: outside }))
  // A different implementation can still write an invalid reference.
  const cross = await sendText(b, pair, { ...reuse, target: outside, sticker: outside })
  controls.set(cross.id, { ...reuse, target: outside })
  assert.equal(messageReactions(net, b.id, controls).reactions.has(outside), false)
  for (const [who, id] of [
    [a, target],
    [b, another],
  ]) {
    const remove = await sendText(who, group, { ...reuse, target: id, active: false })
    controls.set(remove.id, await openMail(net, c, remove))
    assert.equal(state().palettes.size, who === a ? 1 : 0)
  }
  assert.equal(state().reactions.size, 0)
  for (const bad of [
    { edge: 9999 },
    { frames: 25 },
    { ms: 0 },
    { name: '' },
    { url: 'external' },
    { pixels: await pixels(2049) },
    { pixels: await pixels(2047) },
  ])
    await assert.rejects(sendText(a, group, { ...body, sticker: { ...sticker, ...bad } }))
  await assert.rejects(sendText(a, group, { ...body, active: false }))
})
