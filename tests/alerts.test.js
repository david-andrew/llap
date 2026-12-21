// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { service } from './service.js'
import { identity } from '../protocol/events.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
import { prepareMail } from '../protocol/mail.js'
import { relay } from '../protocol/relay.js'
import { relaySettings } from '../protocol/capacity.js'
import { RelayAccess, RelayDenied } from '../protocol/relay-access.js'
import { pushEndpoint, readAlerts, alertDays } from '../protocol/alerts.js'

// Synthetic subscription addresses. Every delivery in this suite uses a
// local function, including the error, restart and cancellation cases.
const firefox = 'https://updates.push.services.mozilla.com/wpush/v2/example_for_only_this_test'
const apple = 'https://web.push.apple.com/another_test_example_x'
const chromium = 'https://fcm.googleapis.com/fcm/send/synthetic:example_token'
const contact = 'mailto:operator@example.org'
const notice = 'This conversation is for our little group.'
async function status(s, access) {
  const response = await access.request(s.base + '/v1/events')
  assert.equal(response.status, 200)
  await response.body.cancel()
  return access.alerts
}
async function group(t, pushRequest) {
  const deliveries = []
  const s = await service(t, null, {
    ...relaySettings({ PUSH_CONTACT: contact }),
    pushRequest: (endpoint, init) => {
      deliveries.push({ endpoint, init })
      return pushRequest ? pushRequest(endpoint, init) : { status: 201 }
    },
  })
  const a = await s.fresh(),
    b = await s.fresh(),
    c = await s.fresh()
  async function link(x, y) {
    for (const [p, q] of [
      [x, y],
      [y, x],
    ]) {
      const response = await s.publish(p.access, p.me, {
        type: 'meet',
        to: q.me.id,
        epoch: s.r.net.epoch(p.me.id, q.me.id),
      })
      assert.equal(response.status, 200)
    }
  }
  await link(a, b)
  await link(b, c)
  async function chat(p, participants = [a, b, c]) {
    const body = await prepareMail(
      s.r.net,
      p.me,
      participants.map((x) => x.me.id),
      { mode: 'message', text: notice },
    )
    const response = await s.publish(p.access, p.me, body)
    assert.equal(response.status, 200)
    return (await response.json()).id
  }
  const event = await chat(a)
  const watch = async (p, endpoint, source = event) => {
    const { key } = await status(s, p.access)
    return p.access.editAlerts({ action: 'watch', event: source, endpoint, key })
  }
  return { s, a, b, c, chat, deliveries, link, event, watch }
}

test('private alerts need explicit configuration, an active admission and a supported browser endpoint', async (t) => {
  const s = await service(t)
  const a = await s.fresh()
  assert.equal(await status(s, a.access), undefined)
  assert.equal((await a.access.request(s.base + '/v1/alerts', { method: 'POST' })).status, 404)
  await assert.rejects(relay(':memory:', { pushContact: contact }), /invitation-only/)
  for (const value of [
    'http://operator.example',
    'javascript:example',
    '',
    false,
    'mailto:operator@example.org\nmore',
  ])
    await assert.rejects(
      relay(':memory:', { accessOrigin: 'https://relay.example', pushContact: value }),
      /PUSH_CONTACT/,
    )
  for (const valid of [apple, firefox, chromium]) assert.equal(pushEndpoint(valid), true)
  for (const wrong of [
    null,
    42,
    apple + '#x',
    apple + '?x',
    apple + '/other',
    apple.replace('https', 'http'),
    apple.replace('apple.com', 'apple.com.invalid'),
    apple.replace('apple.com', 'apple.com:8443'),
    apple.replace('web.push', 'user@web.push'),
    apple.replace('web.push.apple.com', 'localhost'),
    firefox.replace('v2', 'unknown'),
    chromium.replace('/fcm/send', '/something'),
    apple + 'a'.repeat(2048),
  ])
    assert.equal(pushEndpoint(wrong), false)
  for (const value of [
    null,
    '',
    '{',
    '[]',
    ' '.repeat(2049),
    JSON.stringify({ key: 'not-a-key', device: null, watches: [] }),
  ])
    assert.equal(readAlerts(value), undefined)
})

test('only new mail to a selected audience triggers a rate-limited content-free signal', async (t) => {
  const { s, a, b, c, chat, event, watch, deliveries } = await group(t)
  const hidden = await fetch(s.base + '/v1/events')
  assert.equal(hidden.headers.get('LLAP-Alerts'), null)
  assert.equal((await fetch(s.base + '/v1/alerts', { method: 'POST' })).status, 401)
  const initial = await status(s, b.access)
  assert.equal(initial.device, null)
  const direct = await chat(a, [a, c])
  await assert.rejects(watch(b, chromium, direct), RelayDenied)
  const report = await watch(b, chromium)
  assert.equal(report.key, initial.key)
  assert.deepEqual(
    report.watches.map((x) => x.event),
    [event],
  )
  assert.ok(Math.abs(report.watches[0].until - Date.now() - alertDays * 86400000) < 10000)
  assert.equal(report.device, createHash('sha256').update(chromium).digest('base64url'))
  assert.ok(!JSON.stringify(report).includes(chromium))
  assert.deepEqual(await status(s, a.access), initial)
  assert.deepEqual(await watch(b, chromium), report)
  await assert.rejects(watch(b, firefox), RelayDenied)
  await assert.rejects(watch(a, chromium), RelayDenied)
  assert.equal(
    (await s.publish(c.access, c.me, { type: 'post', text: 'A public post', topic: '', place: '' }))
      .status,
    200,
  )
  await chat(b)
  await chat(a, [a, b])
  await s.restart()
  assert.deepEqual(await status(s, b.access), report)
  assert.equal(deliveries.length, 0)
  await chat(c)
  await chat(a)
  assert.equal(deliveries.length, 1)
  const { endpoint, init } = deliveries[0]
  assert.equal(endpoint, chromium)
  assert.equal(init.method, 'POST')
  assert.equal(init.body, undefined)
  assert.equal(init.credentials, 'omit')
  assert.equal(init.redirect, 'error')
  assert.equal(init.headers.TTL, '3600')
  const [, jwt, key] = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(init.headers.Authorization)
  assert.equal(key, report.key)
  const [header, payload, signature] = jwt.split('.')
  const read = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  assert.deepEqual(read(header), { alg: 'ES256', typ: 'JWT' })
  const claims = read(payload)
  assert.deepEqual(claims, { sub: contact, aud: new URL(chromium).origin, exp: claims.exp })
  assert.ok(Math.abs(claims.exp - Date.now() / 1000 - 3600) < 10)
  const raw = Buffer.from(key, 'base64url')
  const publicKey = createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: raw.subarray(1, 33).toString('base64url'),
      y: raw.subarray(33).toString('base64url'),
    },
  })
  assert.equal(
    verify(
      'sha256',
      Buffer.from(header + '.' + payload),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    ),
    true,
  )
  for (const text of [event, a.me.id, b.me.id, c.me.id, notice, chromium])
    for (const output of [init, s.r.stats(), s.requests])
      assert.ok(!JSON.stringify(output).includes(text))
  const log = JSON.stringify([...s.r.net.events.values()])
  for (const text of [notice, chromium, report.device]) assert.ok(!log.includes(text))
  assert.equal(s.r.stats().pushAccepted, 1)
  assert.equal(s.r.stats().pushCombined, 1)
  await s.restart()
  await chat(a)
  assert.equal(deliveries.length, 1)
  assert.deepEqual(await b.access.editAlerts({ action: 'stop', event }), initial)
  assert.equal(s.r.stats().pushDevices, 0)
})

test('blocking, grant revocation, removing a member and expiry stop their device alerts', async (t) => {
  const { s, a, b, c, event, watch, chat, deliveries, link } = await group(t)
  const key = await identity()
  const grant = await s.publish(c.access, c.me, grantDevice(key.id, key.box))
  const me = { ...key, id: c.me.id, device: key.id, grant: (await grant.json()).id }
  const phone = { me, access: new RelayAccess(s.base, me) }
  await phone.access.connect()
  await watch(phone, apple)
  await watch(c, firefox)
  await watch(b, chromium)
  assert.equal(s.r.stats().pushDevices, 3)
  await s.publish(c.access, c.me, revokeDevice(s.r.net, me.grant))
  assert.equal(s.r.stats().pushDevices, 2)
  const db = new DatabaseSync(s.file)
  db.prepare('UPDATE push_choices SET until=0 WHERE slot=?').run(c.me.id)
  db.close()
  await chat(a)
  assert.deepEqual(
    deliveries.map((x) => x.endpoint),
    [chromium],
  )
  assert.equal((await status(s, c.access)).device, null)
  await s.publish(a.access, a.me, { type: 'cut', to: b.me.id, block: false })
  assert.equal(s.r.stats().pushDevices, 0)
  await link(a, b)
  await chat(a)
  assert.equal(deliveries.length, 1)
  await watch(b, apple, event)
  assert.equal(s.r.access.revoke(b.me.id), true)
  assert.equal(s.r.stats().pushDevices, 0)
  await chat(a)
  assert.equal(deliveries.length, 1)
})

test('only that device can clear its picks and delivery failure never rolls back mail', async (t) => {
  const { s, a, b, c, event, watch, chat, deliveries } = await group(t, (endpoint) => {
    if (endpoint === apple) return { status: 410 }
    if (endpoint === firefox) throw Error('Provider unavailable')
    return { status: 429 }
  })
  await watch(b, firefox)
  const two = await chat(b, [a, b])
  await watch(b, firefox, two)
  assert.equal(b.access.alerts.watches.length, 2)
  await c.access.editAlerts({ action: 'stop', event })
  assert.equal((await status(s, b.access)).watches.length, 2)
  await b.access.editAlerts({ action: 'clear' })
  assert.equal(b.access.alerts.device, null)
  await watch(b, firefox)
  await watch(c, apple)
  const id = await chat(a)
  assert.ok(s.r.net.events.has(id))
  assert.equal(deliveries.length, 2)
  assert.equal((await status(s, c.access)).device, null)
  assert.equal(s.r.stats().pushRetired, 1)
  assert.equal(s.r.stats().pushFailures, 1)
  assert.equal(s.r.stats().pushDevices, 1)
})

test('a pending provider does not block messages, duplicate submissions never wake a browser and closing cancels delivery', async (t) => {
  const { s, a, b, deliveries, watch, chat } = await group(
    t,
    (_endpoint, init) =>
      new Promise((_, reject) =>
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
      ),
  )
  await watch(b, apple)
  const wire = await s.r.net.make(
    a.me,
    await prepareMail(s.r.net, a.me, [a.me.id, b.me.id], {
      mode: 'message',
      text: 'Separate audience',
    }),
  )
  const post = () =>
    a.access.request(s.base + '/v1/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(wire),
    })
  const receipt = await post()
  const { id } = await receipt.json()
  assert.equal(deliveries.length, 0)
  await watch(b, apple, id)
  assert.equal((await post()).status, 200)
  assert.equal(deliveries.length, 0)
  const sent = await chat(a)
  assert.equal(deliveries.length, 1)
  assert.equal(s.r.stats().pushPending, 1)
  await s.restart()
  assert.ok(deliveries[0].init.signal.aborted)
  assert.ok(s.r.net.events.has(sent))
  assert.equal(deliveries.length, 1)
})
