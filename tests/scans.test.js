// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { service } from './service.js'
import { identity } from '../protocol/events.js'
import { grantDevice } from '../protocol/devices.js'
import { freshNonce } from '../protocol/live.js'
import { RelayAccess, scanCode, readScanCode, scanTag } from '../protocol/relay-access.js'

test('a group QR identifies a single screen and carries no service address', () => {
  const slot = freshNonce(),
    nonce = freshNonce()
  const text = scanCode(slot, nonce)
  assert.deepEqual(readScanCode(text), { slot, nonce })
  for (const bad of [
    null,
    text + ':',
    text.slice(1),
    text.replace(nonce, '!'.repeat(43)),
    text.replace('scan', 'meet'),
  ])
    assert.equal(readScanCode(bad), undefined)
  assert.throws(() => scanCode(slot, ''))
})

test(
  'only the scanned device sees the temporary hint and no meeting is published',
  { timeout: 10000 },
  async (t) => {
    const s = await service(t)
    const url = s.base + '/v1/scans'
    assert.equal((await fetch(url, { method: 'OPTIONS' })).status, 204)
    assert.equal((await fetch(url, { method: 'POST' })).status, 401)
    const a = await s.fresh()
    const b = await s.fresh()
    const key = await identity()
    const grant = await s.publish(b.access, b.me, grantDevice(key.id, key.box))
    const phone = { ...key, id: b.me.id, device: key.id, grant: (await grant.json()).id }
    const access = new RelayAccess(s.base, phone)
    const hint = freshNonce(),
      code = { slot: phone.grant, nonce: freshNonce() }
    const observed = [],
      closed = new AbortController()
    const online = async (client) => {
      const ready = Promise.withResolvers(),
        finished = Promise.withResolvers()
      const response = await client.request(s.base + '/v1/events')
      await response.text()
      assert.ok(client.scanHints)
      const stream = client.watch((n) => {
        if (n === 3) ready.resolve()
        if (n === 5) finished.resolve()
      }, ready.reject)
      t.after(() => stream.close())
      await ready.promise
      return finished
    }
    const ended = await Promise.all([a.access, b.access, access].map(online))
    for (const [i, client] of [a.access, b.access, access].entries())
      client.watchScan(code.nonce, (value) => observed.push({ i, ...value }), closed.signal)
    const signal = AbortSignal.timeout(5000)
    const got = Promise.withResolvers()
    const other = freshNonce()
    access.watchScan(other, got.resolve, signal)
    await a.access.reportScan(code, hint, signal)
    await a.access.reportScan({ ...code, nonce: other }, hint, signal)
    const expected = { slot: a.me.id, tag: await scanTag(hint) }
    assert.deepEqual(await got.promise, expected)
    assert.deepEqual(observed, [{ i: 2, ...expected }])
    assert.equal(s.r.net.events.size, 3)
    assert.equal(s.r.net.canMessage(a.me.id, b.me.id), false)
    assert.equal(
      (
        await a.access.request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...code, tag: expected.tag, from: phone.grant }),
        })
      ).status,
      400,
    )
    closed.abort()
    await a.access.reportScan(code, hint, signal)
    const blocked = { ...code, nonce: freshNonce() }
    access.watchScan(blocked.nonce, () => observed.push('blocked'), signal)
    assert.equal(
      (await s.publish(b.access, b.me, { type: 'cut', to: a.me.id, block: true })).status,
      200,
    )
    await a.access.reportScan(blocked, hint, signal)
    assert.equal(
      (await s.publish(b.access, b.me, { type: 'cut', to: a.me.id, block: false })).status,
      200,
    )
    await Promise.all(ended.map((x) => x.promise))
    assert.deepEqual(observed, [{ i: 2, ...expected }])
    assert.ok(!JSON.stringify([...s.r.net.events.values()]).includes(code.nonce))
  },
)
