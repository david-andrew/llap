// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createClub, relayReader } from '../examples/club/server.js'
import { identity } from '../protocol/events.js'
import { answerRequest } from '../protocol/membership.js'
import { relay } from '../protocol/relay.js'

const origin = 'https://club.example'
async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return 'http://127.0.0.1:' + server.address().port
}
async function fixture(t) {
  const r = await relay(':memory:')
  t.after(r.close)
  const base = await listen(t, r.app)
  const add = async (user, body) => {
    const event = await r.net.make(user, body)
    const result = await fetch(base + '/v1/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(event),
    })
    assert.ok(result.ok, await result.text())
  }
  const root = await identity(),
    visitor = await identity()
  for (const who of [root, visitor]) {
    await add(who, { type: 'profile', name: 'A person', bio: '', box: who.box })
  }
  for (const [a, b] of [
    [root, visitor],
    [visitor, root],
  ])
    await add(a, { type: 'meet', to: b.id, epoch: [] })
  let reads = 0,
    online = true
  const read = relayReader(base)
  const app = await listen(
    t,
    createServer(
      createClub({
        origin,
        policy: { root: root.id, days: 30 },
        loadNetwork() {
          reads++
          if (!online) throw Error('No update')
          return read()
        },
      }),
    ),
  )
  function send(action, data = {}, cookie = '', headers = {}) {
    return fetch(app + '/api/' + action, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', cookie, ...headers },
      body: typeof data === 'string' ? data : JSON.stringify(data),
    })
  }
  async function start(key = visitor) {
    const res = await send('start')
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const value = res.headers.get('set-cookie')
    assert.match(
      value,
      /^__Host-llap-check=[\w-]{43}; Secure; HttpOnly; Path=\/; SameSite=Strict; Max-Age=300$/,
    )
    const info = await res.json()
    assert.equal(info.request.origin, origin)
    assert.deepEqual(Object.keys(info).sort(), ['days', 'minimum', 'provider', 'request'])
    const proof = await answerRequest(key, info.request)
    const cookie = value.split(';')[0]
    return { cookie, proof, finish: () => send('check', proof, cookie) }
  }
  return {
    app,
    start,
    send,
    reads: () => reads,
    offline: () => {
      online = false
    },
    cut: () => add(root, { type: 'cut', to: visitor.id, block: true }),
  }
}

test('a relying app verifies the signature before reading its own relay and rechecks the graph at use', async (t) => {
  const { app, start, reads, cut, offline } = await fixture(t)
  const check = await start()
  const responses = await Promise.all([check.finish(), check.finish()])
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 401])
  assert.equal(reads(), 1)
  const result = await responses.find((r) => r.ok).json()
  assert.equal(result.allowed, true)
  assert.deepEqual(Object.keys(result).sort(), ['allowed', 'notice'])
  for (const path of [
    '/',
    '/client.js',
    '/protocol/approval.js',
    '/server.js',
    '/protocol/network.js',
  ]) {
    const file = await fetch(app + path)
    assert.equal(file.ok, !path.endsWith('server.js') && !path.endsWith('network.js'))
    assert.ok(!(await file.text()).includes(result.notice))
  }
  const other = await start(await identity())
  assert.deepEqual(await (await other.finish()).json(), { allowed: false })
  const prepared = await start()
  await cut()
  assert.deepEqual(await (await prepared.finish()).json(), { allowed: false })
  offline()
  const stopped = await start()
  assert.equal((await stopped.finish()).status, 503)
  assert.equal((await stopped.finish()).status, 401)
})
test('the example accepts one same-origin attempt in the initiating session and honors cancellation', async (t) => {
  const { send, start, reads } = await fixture(t)
  assert.equal((await send('start', { minimum: 1 })).status, 400)
  assert.equal((await send('start', {}, '', { 'content-type': 'text/plain' })).status, 415)
  for (const headers of [
    { origin: '' },
    { origin: 'https://different.example' },
    { 'sec-fetch-site': 'cross-site' },
  ]) {
    const res = await send('start', {}, '', headers)
    assert.equal(res.status, 403)
    assert.ok(!res.headers.get('access-control-allow-origin'))
    assert.ok(!res.headers.get('set-cookie'))
  }
  const a = await start(),
    b = await start()
  assert.notEqual(a.cookie, b.cookie)
  assert.equal((await send('check', a.proof)).status, 401)
  assert.equal((await send('check', a.proof, b.cookie)).status, 400)
  assert.equal((await b.finish()).status, 401)
  assert.equal((await send('cancel', {}, a.cookie)).status, 200)
  assert.equal((await a.finish()).status, 401)
  for (const wrong of [
    'x'.repeat(4097),
    '{"x":1,"x":2}',
    { allowed: true },
    { ...a.proof, root: a.proof.id },
  ]) {
    const c = await start()
    assert.equal((await send('check', wrong, c.cookie)).status, 400)
    assert.equal((await c.finish()).status, 401)
  }
  assert.equal(reads(), 0)
})
test('expired checks cannot grant access, even if expiry occurs during the refresh', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { start, reads } = await fixture(t)
  const a = await start()
  t.mock.timers.tick(300000)
  assert.equal((await a.finish()).status, 401)
  assert.equal(reads(), 0)
  const { connectionCheck } = await import('../protocol/connection.js')
  const who = await identity()
  const check = connectionCheck(origin, { root: who.id })
  const proof = await answerRequest(who, check.request)
  await assert.rejects(
    check.check(proof, async () => {
      t.mock.timers.tick(300000)
    }),
    /out of date/,
  )
})
