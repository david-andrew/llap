// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network } from '../protocol/network.js'
import { identity, encode, decode, utf } from '../protocol/events.js'
import { freshNonce, permitted, handshake } from '../protocol/live.js'
import {
  invitation,
  invitationText,
  invitationLink,
  invitationPrefix,
  readInvitation,
  encounterHandshake,
  ceremony,
} from '../protocol/encounter.js'

const write = async ({ net, me }, body) => net.ingest(await net.make(me, body))
async function person(name) {
  const me = await identity(),
    net = new Network(),
    key = freshNonce()
  const p = { net, me, key }
  await write(p, { type: 'profile', box: me.box, bio: 'Details for my network', name })
  await write(p, {
    type: 'post',
    text: 'A post I share only after we agree',
    place: 'Here',
    topic: 'Art',
  })
  p.invite = () => invitation(net, me, key)
  p.ticket = await p.invite()
  p.host = () => encounterHandshake(net, me, p.ticket)
  p.dial = (other, host) => encounterHandshake(net, me, p.ticket, other, host.challenge)
  p.gate = (auth) => ceremony(net, me, auth.meeting)
  return p
}
async function start(a, b) {
  const host = a.host()
  const guest = b.dial(await readInvitation(invitationText(a.ticket)), host)
  await host.read(await guest.write())
  assert.equal(await guest.read(await host.write('sdp offer')), 'sdp offer')
  assert.equal(await host.read(await guest.write('sdp answer')), 'sdp answer')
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
    const { next, wire } = await p.active.prepare(q.public)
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
