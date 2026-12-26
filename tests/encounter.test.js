// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { Network, wireOf } from '../protocol/network.js'
import { prepareMail, openMail } from '../protocol/mail.js'
import { extension } from '../protocol/extensions.js'
import { describePublicContent, publicReference, readPublicContent } from '../protocol/content.js'
import { identity, encode, decode, utf } from '../protocol/events.js'
import { grantDevice, revokeDevice, signingHead } from '../protocol/devices.js'
import { merge, pack, unpack } from '../protocol/transfer.js'
import { freshNonce, permitted, handshake } from '../protocol/live.js'
import {
  invitation,
  invitationText,
  invitationLink,
  invitationPrefix,
  deviceInvitationPrefix,
  invitationOwner,
  isMeetingCode,
  availableInvitation,
  readInvitation,
  encounterHandshake,
  offerHistoryReuse,
  ceremony,
} from '../protocol/encounter.js'

const write = async ({ net, me }, body) => net.ingest(await net.make(me, body))
async function person(name) {
  const me = await identity(),
    net = new Network(),
    key = freshNonce()
  const p = { net, me }
  await write(p, { type: 'profile', box: me.box, bio: 'Details for my network', name })
  await write(p, {
    type: 'post',
    text: 'A post I share only after we agree',
    place: 'Here',
    topic: 'Art',
  })
  return screen(net, me, key)
}
async function phone(owner) {
  const key = await identity()
  const grant = await write(owner, grantDevice(key.id, key.box))
  return screen(
    owner.net.copy(),
    { ...key, id: owner.me.id, device: key.id, grant: grant.id },
    freshNonce(),
  )
}
async function screen(net, me, key) {
  const p = { net, me, key }
  p.invite = () => invitation(net, me, key)
  p.ticket = await p.invite()
  p.host = () => encounterHandshake(net, me, p.ticket)
  p.dial = (other, host) => encounterHandshake(net, me, p.ticket, other, host.challenge)
  p.gate = (auth) => ceremony(net, me, auth.meeting)
  return p
}
async function start(a, b, reuse = [false, false]) {
  const host = a.host()
  const guest = b.dial(await readInvitation(invitationText(a.ticket)), host)
  await host.read(await guest.write())
  const [offer, answer] = reuse.map((on, i) => {
    const sdp = 'v=0\r\ns=' + i + '\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'
    return on ? offerHistoryReuse(sdp) : sdp
  })
  assert.equal(await guest.read(await host.write(offer)), offer)
  assert.equal(await host.read(await guest.write(answer)), answer)
  for (const device of [host, guest]) assert.equal(device.meeting.reuse, reuse.every(Boolean))
  assert.ok(host.dataOnly && guest.dataOnly && host.allowed() && guest.allowed())
  assert.equal(host.meeting.session, guest.meeting.session)
  assert.deepEqual(host.meeting.print, guest.meeting.print)
  assert.equal(host.meeting.print.positions.length, 8)
  assert.deepEqual(host.meeting.epoch, guest.meeting.epoch)
  a.active = a.gate(host)
  b.active = b.gate(guest)
  return host.meeting
}
async function agree(a, b) {
  const x = await a.active.confirm(),
    y = await b.active.confirm()
  await a.active.accept(y)
  await b.active.accept(x)
  a.public = await a.active.share()
  b.public = await b.active.share()
}
async function link(a, b) {
  const prepare = async (p, q) => {
    const { next, wire, receipt } = await p.active.prepare(q.public)
    assert.equal(receipt.slot, q.me.grant ?? q.me.id)
    assert.equal(wire.author, p.me.id)
    assert.equal(wire.device, p.me.device)
    assert.equal(wire.grant, p.me.grant)
    assert.equal(wire.body.to, q.me.id)
    assert.equal(wire.prev, signingHead(p.net, p.me.id, p.me.grant))
    p.net.replace(next)
    return JSON.stringify(wire)
  }
  const one = await prepare(a, b),
    two = await prepare(b, a)
  a.net.replace(await a.active.finish(two))
  b.net.replace(await b.active.finish(one))
  for (const p of [a, b]) {
    assert.ok(p.active.finished)
    assert.ok(p.net.edges.get(a.me.id).has(b.me.id))
    assert.ok(p.net.canMessage(a.me.id, b.me.id))
  }
}
test('a phone-camera link contains only the signed invitation in its fragment', async () => {
  const a = await person('梅 · 芽')
  const raw = invitationText(a.ticket)
  for (const app of [
    'https://example.org',
    'https://example.net/app/',
    'http://127.0.0.1:3020/',
    'http://[::1]/',
  ]) {
    const link = invitationLink(a.ticket, app)
    assert.equal(link, new URL(app).href + '#' + raw)
    assert.deepEqual(await readInvitation(link), await readInvitation(raw))
    assert.equal(new URL(link).search, '')
    assert.ok(link.length <= 2048)
  }
  for (const address of [
    'https://example.org/?q=a',
    'https://example.org/#two',
    'https://name@example.org/',
    'http://example.org/',
    'file:///',
    'https://',
    '../app',
    'https://example.org/' + 'x'.repeat(385),
  ]) {
    assert.throws(() => invitationLink(a.ticket, address))
    await assert.rejects(async () => readInvitation(address + '#' + raw))
  }
  for (const value of [
    'https://example.org/' + raw,
    'https://example.org/#' + raw + '#',
    'https://example.org/#' + raw.repeat(9),
  ])
    await assert.rejects(async () => readInvitation(value))
})
test('one scan, matching session words and independent approval precede both public exchanges', async () => {
  const a = await person('Ari'),
    b = await person('Kai')
  const text = invitationText(a.ticket)
  assert.ok(text.length < 1000)
  const invite = new TextDecoder().decode(decode(text.slice(invitationPrefix.length)))
  for (const x of [a.key, a.me.signKey, a.me.boxKey, 'Details', 'A post', 'history', 'events'])
    assert.ok(!invite.includes(x))
  assert.equal(permitted(a.net, a.me, b.me.id), false)
  const session = await start(a, b)
  assert.equal(a.net.people.size, 1)
  assert.equal(b.net.people.size, 1)
  await assert.rejects(a.active.share())
  const first = await b.active.confirm()
  await a.active.accept(first)
  assert.equal(a.active.theirs, true)
  assert.equal(a.active.mine, false)
  await assert.rejects(a.active.accept(first))
  await assert.rejects(a.active.share())
  await assert.rejects(b.active.share())
  await b.active.accept(await a.active.confirm())
  a.public = await a.active.share()
  b.public = await b.active.share()
  assert.equal(a.net.people.size, 1)
  await assert.rejects(a.active.prepare(a.public))
  await link(a, b)
  assert.ok(permitted(a.net, a.me, b.me.id))
  assert.notEqual((await start(a, b)).session, session.session)
})
test('closed invitations, different sessions and altered signed fields cannot be interchanged', async (t) => {
  const a = await person('Ari'),
    b = await person('Kai'),
    c = await person('Jo')
  const raw = JSON.stringify({ ...a.ticket, name: 'Pat' })
  await assert.rejects(async () => readInvitation(invitationPrefix + encode(utf(raw))))
  assert.throws(() => a.dial(a.ticket, a.host()))
  assert.throws(() => b.dial({ ...a.ticket }, a.host()))
  assert.throws(() => b.gate(a.host()))
  const host = a.host(),
    other = a.host()
  const guest = b.dial(a.ticket, host)
  const first = await guest.write()
  await assert.rejects(other.read(first))
  await assert.rejects(handshake(a.net, a.me).read(first))
  await host.read(first)
  const parallel = c.dial(a.ticket, host)
  await parallel.write()
  await assert.rejects(parallel.read(await host.write('offer')))
  const old = await start(a, b)
  const proof = await a.active.confirm()
  const fresh = await start(a, b)
  assert.notDeepEqual(old.print, fresh.print)
  await assert.rejects(b.active.accept(proof))
  a.active.close()
  await assert.rejects(a.active.confirm())
  const now = Date.now
  t.after(() => {
    Date.now = now
  })
  Date.now = () => now() + 301000
  await assert.rejects(b.active.confirm(), /expired/)
  assert.throws(() => a.host(), /expired/)
})
test('fresh cut history on either side is required before signing another link', async () => {
  const a = await person('Ari'),
    b = await person('Kai')
  await start(a, b)
  await agree(a, b)
  await link(a, b)
  const cutA = await write(a, { type: 'cut', to: b.me.id, block: false })
  const cutB = await write(b, { type: 'cut', to: a.me.id, block: false })
  const again = await start(a, b)
  assert.deepEqual(again.epoch, [cutA.id, cutB.id].sort())
  await agree(a, b)
  await link(a, b)
  await start(a, b)
  await agree(a, b)
  await write(a, { type: 'cut', to: b.me.id, block: true })
  await assert.rejects(a.active.prepare(b.public), /expired/)
  assert.throws(() => a.dial(b.ticket, b.host()))
  assert.equal(a.net.canMessage(a.me.id, b.me.id), false)
})
test('a name change, a simultaneous post or an unrelated final event stops the meeting', async () => {
  const a = await person('Ari'),
    b = await person('Kai')
  await start(a, b)
  await agree(a, b)
  await write(a, { type: 'post', text: 'Another tab', place: '', topic: '' })
  await assert.rejects(a.active.prepare(b.public), /changed/)
  const prepared = await b.active.prepare(a.public)
  b.net.replace(prepared.next)
  await assert.rejects(b.active.finish(JSON.stringify(prepared.wire)))
  assert.equal(b.net.paths(b.me.id).size, 1)
  await start(a, b)
  await write(b, { type: 'profile', box: b.me.box, name: 'New name', bio: '' })
  await assert.rejects(b.active.confirm(), /expired/)
})

test('a linked phone can host or scan with another person’s original or linked device', async () => {
  for (const [host, guest] of [
    [true, false],
    [false, true],
    [true, true],
  ]) {
    const one = await person('Ari')
    const two = await person('Jo')
    const a = host ? await phone(one) : one
    const b = guest ? await phone(two) : two
    for (const p of [a, b]) {
      assert.equal(invitationOwner(p.ticket), p.me.id)
      const code = invitationText(p.ticket)
      assert.equal(isMeetingCode(code), true)
      assert.ok(code.startsWith(p.me.device ? deviceInvitationPrefix : invitationPrefix))
      const link = invitationLink(p.ticket, 'https://example.org/')
      assert.ok(link.length <= 550)
      const checked = await readInvitation(link)
      assert.deepEqual(checked, p.ticket)
      const text = JSON.stringify(checked)
      for (const hidden of [
        p.key,
        p.me.signKey,
        p.me.boxKey,
        'A post',
        'Details',
        'history',
        'events',
      ])
        assert.ok(!text.includes(hidden))
      if (p.me.device) {
        assert.equal(checked.slot, p.me.grant)
        assert.ok(Object.isFrozen(checked.grant))
        assert.ok(Object.isFrozen(checked.grant.body))
        assert.ok(!text.includes(one.me.signKey) && !text.includes(two.me.signKey))
      }
    }
    await start(a, b)
    assert.equal(a.net.people.size, 1)
    assert.equal(b.net.people.size, 1)
    await assert.rejects(a.active.share())
    await agree(a, b)
    await link(a, b)
    for (const [p, root, other] of [
      [a, one, two],
      [b, two, one],
    ]) {
      assert.equal(p.net.people.size, 2)
      assert.ok(p.net.canMessage(root.me.id, other.me.id))
      if (!p.me.device) continue
      assert.equal(p.net.heads.get(root.me.id), root.net.heads.get(root.me.id))
      const { next } = await merge(root.net, p.net)
      assert.ok(next.canMessage(root.me.id, other.me.id))
      await assert.rejects(p.net.make(p.me, { type: 'cut', to: other.me.id, block: false }))
    }
  }
})

test('meeting codes check the exact grant, device signature, prefix, and profile identity', async () => {
  const owner = await person('Ari')
  const a = await phone(owner)
  const b = await phone(owner)
  const code = invitationText(a.ticket)
  const parts = code.slice(deviceInvitationPrefix.length).split('.')
  assert.equal(parts.length, 11)
  const changed = (i, field) => deviceInvitationPrefix + parts.with(i, field).join('.')
  for (const text of [
    changed(0, b.me.device),
    changed(1, b.me.grant),
    changed(2, '0' + parts[2]),
    changed(3, b.me.device),
    changed(4, owner.me.box),
    changed(5, b.ticket.grant.sig),
    changed(6, b.ticket.room),
    changed(7, b.ticket.nonce),
    changed(8, '+' + parts[8]),
    changed(9, encode(utf('Jo'))),
    changed(10, owner.ticket.sig),
    code + '.',
    code.slice(0, -1),
    invitationPrefix + encode(utf(JSON.stringify(a.ticket))),
    invitationText(owner.ticket).replace(invitationPrefix, deviceInvitationPrefix),
  ])
    await assert.rejects(async () => readInvitation(text))
  assert.throws(() => b.dial(a.ticket, a.host()))
  assert.throws(() => owner.dial(b.ticket, b.host()))
  assert.throws(() => a.dial(owner.ticket, owner.host()))
  assert.throws(() => encounterHandshake(b.net, b.me, a.ticket))
  assert.equal(availableInvitation(owner.net, owner.me, a.ticket), false)
  assert.equal(availableInvitation(owner.net, owner.me, { ...a.ticket }), false)
  const longest = await phone(await person('猫'.repeat(48)))
  assert.ok(invitationText(longest.ticket).length < 700)
  assert.deepEqual(
    await readInvitation(invitationLink(longest.ticket, 'https://example.org/')),
    longest.ticket,
  )
  const punctuation = await phone(await person('\ufeffA. Jo / 🌲 #'))
  assert.deepEqual(await readInvitation(invitationText(punctuation.ticket)), punctuation.ticket)
})

test('a known device removal stops a new scan, a pending comparison and release of history', async () => {
  const owner = await person('Ari')
  const a = await phone(owner)
  const b = await person('Jo')
  await start(a, b)
  await a.active.accept(await b.active.confirm())
  await b.active.accept(await a.active.confirm())
  await write(owner, revokeDevice(owner.net, a.me.grant))
  b.net.replace((await merge(b.net, owner.net)).next)
  assert.equal(availableInvitation(b.net, b.me, a.ticket), false)
  assert.throws(() => b.dial(a.ticket, a.host()))
  await assert.rejects(b.active.share(), /expired/)
  a.net.replace((await merge(a.net, owner.net)).next)
  await assert.rejects(a.active.share(), /expired/)
  await assert.rejects(a.invite())
  assert.equal(b.net.canMessage(b.me.id, owner.me.id), false)
})

test('history and final confirmation must come from the same authorized signing stream', async () => {
  const owner = await person('Ari')
  const a = await phone(owner)
  const sibling = await phone(owner)
  const b = await person('Jo')
  await start(a, b)
  await agree(a, b)
  await assert.rejects(b.active.prepare(JSON.stringify(await pack(owner.net, owner.me))))
  await assert.rejects(b.active.prepare(JSON.stringify(await pack(sibling.net, sibling.me))))
  const fromA = await a.active.prepare(b.public)
  const fromB = await b.active.prepare(a.public)
  await assert.rejects(b.active.finish(JSON.stringify(fromA.wire)))
  b.net.replace(fromB.next)
  const fromRoot = await b.net.make(owner.me, fromA.wire.body)
  await assert.rejects(b.active.finish(JSON.stringify(fromRoot)))
  await write(owner, revokeDevice(owner.net, a.me.grant))
  b.net.replace((await merge(b.net, owner.net)).next)
  await assert.rejects(b.active.finish(JSON.stringify(fromA.wire)))
  assert.equal(b.net.canMessage(b.me.id, owner.me.id), false)
})

test('a change on either the device stream or its owner stream interrupts the exchange', async () => {
  for (const onPhone of [true, false]) {
    const owner = await person('Ari')
    const a = await phone(owner)
    const b = await person('Jo')
    await start(a, b)
    await agree(a, b)
    await write(onPhone ? a : owner, { type: 'post', text: 'A new update', topic: '', place: '' })
    if (!onPhone) a.net.replace((await merge(a.net, owner.net)).next)
    await assert.rejects(a.active.prepare(b.public), /changed/)
    assert.equal(a.net.people.size, 1)
  }
})

test('a new phone can extend a known profile but a competing device grant cannot', async () => {
  const a = await person('Ari')
  const b = await person('Jo')
  await start(a, b)
  await agree(a, b)
  await link(a, b)
  const secondCopy = { me: a.me, net: a.net.copy() }
  const first = await phone(a)
  const competing = await phone(secondCopy)
  assert.equal(availableInvitation(b.net, b.me, first.ticket), true)
  assert.equal(b.net.devices.size, 0)
  await start(first, b)
  await agree(first, b)
  await link(first, b)
  assert.equal(availableInvitation(b.net, b.me, competing.ticket), false)
  assert.throws(() => b.dial(competing.ticket, competing.host()))
  assert.equal(b.net.devices.size, 1)
  assert.equal(b.net.forks.size, 0)
})

test('owner cuts set the comparison epoch on linked devices and a block stops a second scan', async () => {
  const owner = await person('Ari')
  const a = await phone(owner)
  const b = await person('Jo')
  await start(a, b)
  await agree(a, b)
  await link(a, b)
  owner.net.replace((await merge(owner.net, a.net)).next)
  const cut = await write(owner, { type: 'cut', to: b.me.id, block: false })
  a.net.replace((await merge(a.net, owner.net)).next)
  const again = await start(a, b)
  assert.deepEqual(again.epoch, [cut.id])
  await agree(a, b)
  await link(a, b)
  await write(b, { type: 'cut', to: owner.me.id, block: true })
  assert.equal(availableInvitation(b.net, b.me, a.ticket), false)
  assert.throws(() => b.dial(a.ticket, a.host()))
  assert.equal(b.net.canMessage(b.me.id, a.me.id), false)
})

test('inventory needs both confirmations and a capability from each screen', async () => {
  const a = await person('Ada'),
    b = await person('Bo')
  for (const flags of [
    [false, true],
    [true, false],
  ]) {
    await start(a, b, flags)
    await agree(a, b)
    assert.throws(() => a.active.inventory())
    assert.equal((await unpack(a.public)).sender, a.me.id)
  }
  await start(a, b, [true, true])
  assert.throws(() => a.active.inventory())
  await b.active.accept(await a.active.confirm())
  assert.throws(() => b.active.inventory())
  await a.active.accept(await b.active.confirm())
  await assert.rejects(a.active.share('[]'))
  const mine = a.active.inventory(),
    theirs = b.active.inventory()
  assert.throws(() => a.active.inventory())
  await assert.rejects(a.active.share())
  await assert.rejects(a.active.share(JSON.stringify([a.me.id, a.me.id])))
  await assert.rejects(a.active.share('["unknown"]'))
  a.public = await a.active.share(theirs)
  b.public = await b.active.share(mine)
  assert.equal((await unpack(a.public)).net.tip, a.net.tip)
  await link(a, b)
})

test('a meeting reuses shared photos across different orders, retains new records and rejects invalid references', async (t) => {
  const a = await phone(await person('Ada')),
    b = await person('Bo')
  const body = {
    type: 'post',
    topic: '',
    place: '',
    text: 'Shared photo',
    image: 'data:image/jpeg;base64,' + randomBytes(150000).toString('base64'),
  }
  const photo = await write(a, body)
  await start(a, b)
  await agree(a, b)
  await link(a, b)
  // Both know the same photo and confirmations, in different orders.
  assert.notEqual(a.net.tip, b.net.tip)
  const fresh = await write(b, { type: 'post', topic: '', place: '', text: 'Brand new' })
  await start(a, b, [true, true])
  await a.active.accept(await b.active.confirm())
  await b.active.accept(await a.active.confirm())
  const mine = a.active.inventory(),
    theirs = b.active.inventory()
  const bytes = (...texts) => texts.reduce((sum, text) => sum + gzipSync(text).length, 0)
  const full = bytes(
    JSON.stringify(await pack(a.net, a.me)),
    JSON.stringify(await pack(b.net, b.me)),
  )
  a.public = await a.active.share(theirs)
  b.public = await b.active.share(mine)
  assert.ok(!b.public.includes(body.image))
  assert.ok(b.public.includes('Brand new'))
  const reduced = bytes(a.public, b.public, mine, theirs)
  assert.ok(reduced < full / 20)
  t.diagnostic('Both directions, gzip bytes including inventories: ' + reduced + ' vs ' + full)
  const packet = JSON.parse(a.public)
  assert.ok(packet.events.every(Number.isInteger))
  await assert.rejects(unpack(a.public))
  const original = b.net.tip
  for (const bad of [-1, 0.5, 999999, packet.events[1]]) {
    const copy = structuredClone(packet)
    copy.events[0] = bad
    await assert.rejects(b.active.prepare(JSON.stringify(copy)))
  }
  const swap = structuredClone(packet)
  swap.events.reverse()
  await assert.rejects(b.active.prepare(JSON.stringify(swap)))
  assert.equal(b.net.tip, original)
  await link(a, b)
  assert.ok(a.net.events.has(fresh.id))
  assert.equal(b.net.events.get(photo.id).body.image, body.image)
})

test('a block arriving after inventory prevents sharing the history', async () => {
  const a = await person('Ada'),
    b = await person('Bo')
  await start(a, b)
  await agree(a, b)
  await link(a, b)
  await start(a, b, [true, true])
  await a.active.accept(await b.active.confirm())
  await b.active.accept(await a.active.confirm())
  const theirs = b.active.inventory()
  a.active.inventory()
  await write(a, { type: 'cut', to: b.me.id, block: true })
  await assert.rejects(a.active.share(theirs), /expired/)
})

test('a first meeting and messaging work before a public photo arrives', async () => {
  const a = await person('Ada'),
    b = await person('Bo')
  const photos = extension('example.avatar.v1', publicReference)
  const bytes = randomBytes(250000)
  const ref = await describePublicContent(bytes)
  const record = await write(a, photos.event(ref))
  await start(a, b, [true, true])
  await a.active.accept(await b.active.confirm())
  await b.active.accept(await a.active.confirm())
  const mine = a.active.inventory(),
    theirs = b.active.inventory()
  a.public = await a.active.share(theirs)
  b.public = await b.active.share(mine)
  assert.ok(utf(a.public).length < 4096)
  assert.ok(a.public.includes(ref.sha256))
  await link(a, b)
  const [photo] = photos.read(b.net, b.me.id)
  assert.equal(photo.author, a.me.id)
  assert.equal(photo.id, record.id)
  const cache = new Map()
  const lookup = (key) => cache.get(key)
  assert.equal(await readPublicContent(photo.value, lookup), undefined)
  const note = { mode: 'message', text: 'Good to meet you!' }
  const mail = await write(a, await prepareMail(a.net, a.me, [a.me.id, b.me.id], note))
  const received = await b.net.ingest(wireOf(mail))
  assert.equal((await openMail(b.net, b.me, received)).text, note.text)
  const tip = b.net.tip
  cache.set(ref.sha256, new Uint8Array(bytes.length))
  await assert.rejects(readPublicContent(photo.value, lookup), /match/)
  cache.set(ref.sha256, bytes)
  assert.deepEqual(await readPublicContent(photo.value, lookup), new Uint8Array(bytes))
  assert.equal(b.net.tip, tip)
  assert.ok(b.net.canMessage(b.me.id, a.me.id))
})
