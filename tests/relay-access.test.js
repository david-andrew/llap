// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { identity, encode } from '../protocol/events.js'
import { prepareFileMail, openFileMail, openMail } from '../protocol/mail.js'
import { relaySettings } from '../protocol/capacity.js'
import { Network } from '../protocol/network.js'
import { revokeDevice, grantDevice } from '../protocol/devices.js'
import { relay } from '../protocol/relay.js'
import { RelayView } from '../protocol/relay-view.js'
import {
  accessOrigin,
  invitationText,
  readRelayInvitation,
  readRelaySpace,
  readRelayMedia,
  MediaUnavailable,
  answerRelay,
  RelayAccess,
  RelayDenied,
} from '../protocol/relay-access.js'

const local = 'http://127.0.0.1'
const allow = (who, name = 'Person') => ({ type: 'profile', name, box: who.box, bio: '' })
const post = (text) => ({ type: 'post', text, topic: '', place: '' })
async function service(t, setup, settings = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'llap-service-'))
  const file = join(dir, 'history.sqlite')
  let r
  const requests = []
  const server = createServer((req, res) => {
    requests.push([req.method, req.url])
    return r.handle(req, res)
  })
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    r?.close()
    await rm(dir, { force: true, recursive: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = local + ':' + server.address().port
  if (setup) await setup({ dir, file, base })
  const start = async () => {
    r = await relay(file, { ...settings, accessOrigin: base })
  }
  await start()
  async function publish(access, me, body) {
    const wire = await r.net.make(me, body)
    return access.request(base + '/v1/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(wire),
    })
  }
  async function fresh(invitation = r.access.issue(), me = identity()) {
    me = await me
    const access = new RelayAccess(base, me)
    await access.connect(invitation)
    const response = await publish(access, me, allow(me))
    assert.equal(response.status, 200)
    return { access, me }
  }
  return {
    get r() {
      return r
    },
    base,
    dir,
    file,
    requests,
    publish,
    fresh,
    async restart() {
      r.close()
      r = null
      await start()
    },
  }
}

test('a space estimate is optional and only visible to a signed-in reader', async (t) => {
  const { base, r, fresh } = await service(t)
  const url = base + '/v1/events'
  const denied = await fetch(url)
  assert.equal(denied.status, 401)
  assert.equal(denied.headers.get('LLAP-Space'), null)
  const { access } = await fresh()
  assert.equal(access.space, undefined)
  const page = await access.request(url)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('Access-Control-Expose-Headers'), /LLAP-Space/)
  const { historyBytes, ordinaryBytes, ordinaryRecords } = r.stats()
  const expected = {
    bytes: historyBytes,
    byteLimit: ordinaryBytes,
    records: 1,
    recordLimit: ordinaryRecords,
  }
  assert.deepEqual(access.space, expected)
  assert.ok(Object.isFrozen(access.space))
  assert.deepEqual(readRelaySpace(JSON.stringify({ ...expected, recordLimit: 1, records: 2 })), {
    ...expected,
    recordLimit: 1,
    records: 2,
  })
  access.close()
  assert.equal(access.space, undefined)
  for (const bad of [
    null,
    '',
    '{',
    ' '.repeat(512) + JSON.stringify(expected),
    '{"bytes":0,"bytes":1,"byteLimit":10,"records":1,"recordLimit":2}',
    ...[
      { records: -1 },
      { records: 1.1 },
      { byteLimit: 0 },
      { bytes: 2 ** 53 },
      { bytes: '15' },
      { unused: true },
    ].map((diff) => JSON.stringify({ ...expected, ...diff })),
  ])
    assert.equal(readRelaySpace(bad), undefined)
})

test('an invitation belongs to a specific secure origin and expires separately from a graph link', async () => {
  const me = await identity()
  const invite = { origin: 'https://relay.example.org', code: me.id, until: Date.now() + 40000 }
  const text = invitationText(invite)
  assert.deepEqual(readRelayInvitation(text), invite)
  for (const value of [
    text + '.',
    text + ':extra',
    '#' + text,
    text.replace(me.id, 'x'),
    'llap:join:1:',
    '',
    false,
  ])
    assert.throws(() => readRelayInvitation(value))
  for (const origin of [
    'https://login@site.example',
    'https://example.org/',
    'https://example.org#fail',
    'http://example.org',
    'http://localhost.example.org',
    'data:text/plain,x',
    'null',
    'https://relay.example.org:443',
  ])
    assert.equal(accessOrigin(origin), false)
  assert.throws(() => invitationText({ ...invite, until: Date.now() - 1000 }))
  const a = new RelayAccess('https://other.example.org', me)
  await assert.rejects(a.connect(invite), RelayDenied)
  await assert.rejects(a.request(invite.origin + '/v1/events'), RelayDenied)
  await assert.rejects(a.request(a.origin + '/other'), RelayDenied)
  a.close()
  await assert.rejects(a.connect(), { name: 'AbortError' })
})
test('an invitation admits one profile, fresh logins and restarts keep signed data and device permissions separate', async (t) => {
  const s = await service(t)
  const { base } = s
  const invitation = s.r.access.issue({ host: true })
  for (const path of ['/v1/events', '/v1/updates']) {
    assert.equal((await fetch(base + path)).status, 401)
    const preflight = await fetch(base + path, { method: 'OPTIONS' })
    assert.equal(preflight.status, 204)
    assert.match(preflight.headers.get('access-control-allow-headers'), /authorization/)
  }
  const { me, access } = await s.fresh(invitation)
  assert.ok(access.canInvite)
  const second = await access.invite()
  const one = new RelayAccess(base, await identity())
  const two = new RelayAccess(base, await identity())
  const settled = await Promise.allSettled([one.connect(second), two.connect(second)])
  assert.deepEqual(settled.map((v) => v.status).sort(), ['fulfilled', 'rejected'])
  await assert.rejects(new RelayAccess(base, await identity()).connect(second), RelayDenied)
  const next = await access.invite()
  const guest = await s.fresh(next)
  assert.equal(guest.access.canInvite, false)
  await assert.rejects(guest.access.invite(), RelayDenied)
  assert.equal(s.r.net.canMessage(me.id, guest.me.id), false)
  assert.equal((await s.publish(guest.access, me, post('another author'))).status, 403)
  assert.equal((await s.publish(access, me, post('hello'))).status, 200)
  const view = new RelayView(base, guest.access)
  const before = await view.join(new Network())
  assert.equal(before.next.events.size, 3)
  await assert.rejects(s.r.pull(base), /not repeat/)
  assert.ok(!JSON.stringify([...s.r.net.events.values()]).includes(invitation.code))
  for (const { code } of [invitation, next, second]) {
    assert.ok(!JSON.stringify(s.requests).includes(code))
    assert.ok(!JSON.stringify(s.r.stats()).includes(code))
  }
  await s.restart()
  assert.equal((await s.publish(access, me, post('after restart'))).status, 200)
  const after = await view.refresh(before.next)
  assert.equal(after.next.events.size, 4)
  const known = new RelayAccess(base, me)
  await known.connect(invitation)
  assert.equal(known.canInvite, true)
  const pending = await access.invite()
  assert.equal(s.r.access.revoke(me.id), true)
  await assert.rejects(known.request(base + '/v1/events'), RelayDenied)
  await assert.rejects(new RelayAccess(base, await identity()).connect(pending), RelayDenied)
  await assert.rejects(access.connect(null, AbortSignal.abort()), { name: 'AbortError' })
  await s.restart()
  await assert.rejects(new RelayAccess(base, me).connect(s.r.access.issue()), RelayDenied)
  await assert.rejects(relay(s.file), /ACCESS_ORIGIN/)
  await assert.rejects(relay(s.file, { accessOrigin: 'https://else.example' }), /ACCESS_ORIGIN/)
})
test('a fresh challenge is one-use and checks the selected service and the exact device', async (t) => {
  const { r, base } = await service(t)
  const me = await identity()
  const slot = r.access.issue({ host: true })
  const q = r.access.challenge({})
  await assert.rejects(answerRelay(me, 'https://bad.example', q, slot.code))
  const proof = await answerRelay(me, base, q, slot.code)
  const session = await r.access.login(proof)
  assert.ok(session.canInvite)
  await assert.rejects(r.access.login(proof))
  const next = r.access.challenge({})
  const changed = await answerRelay(me, base, next)
  await assert.rejects(r.access.login({ ...changed, code: slot.code }))
  await assert.rejects(r.access.login(changed))
  const expired = r.access.challenge({})
  await assert.rejects(answerRelay(me, base, { ...expired, until: Date.now() - 1 }))
  assert.equal(r.net.events.size, 0)
})
test('revoking a paired device cuts off its subscription and leaves the original profile online', async (t) => {
  const s = await service(t)
  const { me, access } = await s.fresh(s.r.access.issue({ host: true }))
  const key = await identity()
  const grant = await s.publish(access, me, grantDevice(key.id, key.box))
  const tablet = { ...key, id: me.id, device: key.id, grant: (await grant.json()).id }
  const other = new RelayAccess(s.base, tablet)
  await other.connect()
  assert.equal(other.canInvite, false)
  await assert.rejects(other.invite(), RelayDenied)
  assert.equal((await s.publish(other, tablet, post('from tablet'))).status, 200)
  assert.equal((await s.publish(other, me, post('from primary'))).status, 403)
  const updates = await other.request(s.base + '/v1/updates', { signal: AbortSignal.timeout(4000) })
  const reader = updates.body.getReader()
  assert.equal((await reader.read()).done, false)
  const result = await s.publish(access, me, revokeDevice(s.r.net, tablet.grant))
  assert.equal(result.status, 200)
  assert.equal((await reader.read()).done, true)
  await assert.rejects(other.request(s.base + '/v1/events'), RelayDenied)
  assert.equal((await access.request(s.base + '/v1/events')).status, 200)
})
test('the local host invitation is written once, with no session token in a log or event', async (t) => {
  const command = fileURLToPath(new URL('../examples/invitation.js', import.meta.url))
  let invite
  const s = await service(t, async ({ dir, file, base }) => {
    const out = join(dir, 'join.txt')
    const args = [command, '--host-link', file, base, 'https://site.example', out]
    const output = execFileSync(process.execPath, args, { encoding: 'utf-8' })
    const value = (await readFile(out, 'utf-8')).trim()
    if (process.platform !== 'win32') assert.equal((await stat(out)).mode & 0o777, 0o600)
    assert.ok(value.startsWith('https://site.example/#llap:join:1:'))
    invite = readRelayInvitation(value.split('#')[1])
    assert.ok(!output.includes(invite.code))
    assert.throws(() => execFileSync(process.execPath, args, { stdio: 'pipe' }))
    assert.equal((await readFile(out, 'utf-8')).trim(), value)
  })
  const { me, access } = await s.fresh(invite)
  assert.equal(access.canInvite, true)
  execFileSync(process.execPath, [command, '--remove-profile', s.file, s.base, me.id])
  await assert.rejects(access.request(s.base + '/v1/events'), RelayDenied)
})

test(
  'a protected stream carries counts and closes with the unlocked profile',
  { timeout: 6000 },
  async (t) => {
    const s = await service(t)
    const { access, me } = await s.fresh()
    const ready = Promise.withResolvers(),
      changed = Promise.withResolvers()
    const watch = access.watch(
      (count) => {
        if (count === 1) ready.resolve()
        if (count === 2) changed.resolve()
      },
      (error) => {
        ready.reject(error)
        changed.reject(error)
      },
    )
    t.after(() => watch.close())
    await ready.promise
    await s.publish(access, me, post('signal only'))
    await changed.promise
    assert.equal(
      s.requests.some(([method, path]) => method === 'GET' && path === '/v1/updates'),
      true,
    )
    access.close()
    await assert.rejects(access.request(s.base + '/v1/updates'), { name: 'AbortError' })
  },
)
test('a denied and a malformed request do not redeem a valid invitation', async (t) => {
  const s = await service(t)
  const data = s.r.access.issue()
  const owner = await identity()
  const q = s.r.access.challenge({})
  const answer = await answerRelay(owner, s.base, q, data.code)
  await assert.rejects(s.r.access.login({ ...answer, owner: (await identity()).id }))
  const second = await s.fresh(data, owner)
  await assert.rejects(new RelayAccess(s.base, owner).connect(s.r.access.issue()), RelayDenied)
  assert.equal(second.access.canInvite, false)
  assert.equal(
    (
      await fetch(s.base + '/v1/access/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ proof: 'x'.repeat(4096) }),
      })
    ).status,
    413,
  )
  assert.equal(s.r.net.events.size, 1)
})

test(
  'an open count stream renews without pausing and reports a real service interruption',
  { timeout: 10000 },
  async (t) => {
    const s = await service(t)
    const login = s.r.access.login
    let calls = 0
    // Shorten just the advertised lifetime of the first local session.
    s.r.access.login = async (proof) => {
      const result = await login(proof)
      if (++calls === 1) result.until = Date.now() + 2000
      return result
    }
    const { access, me } = await s.fresh()
    const ready = Promise.withResolvers(),
      updated = Promise.withResolvers(),
      paused = Promise.withResolvers()
    const seen = []
    let pauses = 0
    const stream = access.watch(
      (n) => {
        seen.push(n)
        if (n === 1 && calls === 2) ready.resolve()
        if (n === 2) updated.resolve()
      },
      () => {
        pauses++
        paused.resolve()
      },
    )
    t.after(() => access.close())
    await ready.promise
    assert.deepEqual(seen, [1, 1])
    assert.equal(calls, 2)
    assert.equal(pauses, 0)
    assert.equal((await s.publish(access, me, post('first post after renewal'))).status, 200)
    await updated.promise
    assert.deepEqual(seen, [1, 1, 2])
    await s.restart()
    await paused.promise
    assert.equal(pauses, 1)
    stream.close()
  },
)

const recording = {
  mode: 'voice',
  text: 'A message for the people in my chat.',
  duration: 1200,
  mime: 'audio/ogg',
  data: encode(Uint8Array.from([79, 103, 103, 83, ...new Uint8Array(28)])),
}
async function withFiles(t, settings = {}) {
  const s = await service(t, null, { maxMediaBytes: 1024, mediaDays: 7, ...settings })
  const a = await s.fresh()
  const b = await s.fresh()
  const c = await s.fresh()
  for (const [one, two] of [
    [a, b],
    [b, a],
    [b, c],
    [c, b],
  ]) {
    const r = await s.publish(one.access, one.me, {
      type: 'meet',
      to: two.me.id,
      epoch: s.r.net.epoch(one.me.id, two.me.id),
    })
    assert.equal(r.status, 200)
  }
  const prepare = async () => {
    const { body, upload } = await prepareFileMail(
      s.r.net,
      a.me,
      [a.me.id, b.me.id],
      recording,
      undefined,
      s.base,
      7,
    )
    return { event: await s.r.net.make(a.me, body), ...upload }
  }
  const publish = (content, who = a) =>
    who.access.request(s.base + '/v1/media', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(content),
    })
  return { s, a, b, c, prepare, publish }
}
test('temporary media shares a commit with its message and survives a restart for the original participants', async (t) => {
  const { s, a, b, c, prepare, publish } = await withFiles(t)
  const { base } = s
  const page = await b.access.request(base + '/v1/events')
  assert.match(page.headers.get('access-control-expose-headers'), /LLAP-Media/)
  assert.deepEqual(b.access.media, { bytes: 0, byteLimit: 1024, days: 7 })
  assert.equal((await fetch(base + '/v1/media/read', { method: 'POST' })).status, 401)
  const before = s.r.net.events.size
  const item = await prepare()
  assert.equal((await publish(item, c)).status, 403)
  assert.equal((await publish({ ...item, days: 30 })).status, 400)
  assert.equal((await publish({ ...item, cipher: 'invalid' })).status, 400)
  assert.equal((await publish({ ...item, url: 'https://invalid.example' })).status, 400)
  assert.equal(
    (await publish({ ...item, event: await s.r.net.make(a.me, post('No file')) })).status,
    400,
  )
  assert.equal(s.r.net.events.size, before)
  assert.equal(s.r.stats().mediaBytes, 0)
  const result = await publish(item)
  assert.equal(result.status, 200)
  const { id } = await result.json()
  assert.equal(s.r.net.events.size, before + 1)
  assert.equal(s.r.stats().mediaBytes, 48)
  assert.equal((await publish(item)).status, 200)
  assert.equal((await publish({ ...item, cipher: encode(new Uint8Array(48)) })).status, 409)
  assert.equal(s.r.stats().mediaFiles, 1)
  const history = await (await c.access.request(base + '/v1/events')).text()
  assert.ok(!history.includes(item.cipher))
  assert.ok(!history.includes(recording.text))
  assert.deepEqual(c.access.media, { bytes: 48, byteLimit: 1024, days: 7 })
  await assert.rejects(c.access.readMedia(id), MediaUnavailable)
  await s.restart()
  const event = s.r.net.events.get(id)
  for (const { access, me } of [a, b]) {
    const data = await openFileMail(s.r.net, me, event, null, access)
    assert.deepEqual(data, recording)
  }
  assert.ok(s.requests.every(([, url]) => !url.includes(id)))
  const status = JSON.stringify(s.r.stats())
  for (const secret of [recording.text, item.cipher, a.me.id, id])
    assert.ok(!status.includes(secret))
  const block = await s.publish(b.access, b.me, { type: 'cut', to: a.me.id, block: true })
  assert.equal(block.status, 200)
  await assert.rejects(a.access.readMedia(id), MediaUnavailable)
  await assert.rejects(b.access.readMedia(id), MediaUnavailable)
})

test('a write fault or full file space leaves the signing head, history counters and file store consistent', async (t) => {
  const { s, a, b, prepare, publish } = await withFiles(t, { maxMediaBytes: 48 })
  const event = await prepare()
  const before = s.r.stats()
  const db = new DatabaseSync(s.file)
  t.after(() => db.close())
  db.exec(
    "CREATE TRIGGER test_failure BEFORE INSERT ON relay_media BEGIN SELECT RAISE(ABORT,'Database unavailable'); END",
  )
  assert.equal((await publish(event)).status, 503)
  assert.equal(s.r.stats().historyBytes, before.historyBytes)
  assert.equal(s.r.stats().events, before.events)
  assert.equal(s.r.stats().mediaBytes, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM log').get().n, before.events)
  db.exec('DROP TRIGGER test_failure')
  const first = await publish(event)
  assert.equal(first.status, 200)
  const { id } = await first.json()
  const after = s.r.stats()
  assert.equal(after.mediaStatus, 'full')
  const second = await prepare()
  const refusal = await publish(second)
  assert.equal(refusal.status, 503)
  assert.equal((await refusal.json()).code, 'media-capacity')
  assert.equal(s.r.stats().events, after.events)
  assert.equal(s.r.stats().historyBytes, after.historyBytes)
  assert.equal(s.r.stats().mediaBytes, 48)
  assert.equal(s.r.stats().mediaCapacityStops, 1)
  assert.equal((await publish(event)).status, 200)
  db.prepare('UPDATE relay_media SET expires=0 WHERE event=?').run(id)
  await assert.rejects(b.access.readMedia(id), MediaUnavailable)
  assert.equal((await publish(event)).status, 409)
  assert.equal(s.r.stats().mediaBytes, 0)
  assert.equal((await publish(second)).status, 200)
  assert.equal(db.prepare('SELECT count(*) AS n FROM relay_media').get().n, 1)
  await s.restart()
  assert.equal(s.r.stats().mediaBytes, 48)
  assert.equal((await openMail(s.r.net, b.me, s.r.net.events.get(id))).text, recording.text)
  assert.equal((await s.publish(a.access, a.me, post('Still working.'))).status, 200)
})
test('media needs a configured invitation service and never accepts an unbounded retention period', async (t) => {
  const settings = relaySettings({ MAX_MEDIA_BYTES: '1200', MEDIA_DAYS: '365' })
  assert.deepEqual(settings, { maxMediaBytes: 1200, mediaDays: 365 })
  await assert.rejects(relay(':memory:', settings), /invitation-only/)
  await assert.rejects(relay(':memory:', { accessOrigin: local, mediaDays: 2 }), /MAX_MEDIA_BYTES/)
  await assert.rejects(
    relay(':memory:', { accessOrigin: local, mediaDays: 366, maxMediaBytes: 100 }),
    /MEDIA_DAYS/,
  )
  assert.throws(() => relaySettings({ MAX_MEDIA_BYTES: '-1' }))
  for (const days of [null, '90', 3560, 0, 1.5])
    assert.equal(readRelayMedia(JSON.stringify({ days, bytes: 1, byteLimit: 1000 })), undefined)
  const s = await service(t)
  const a = await s.fresh()
  const list = await a.access.request(s.base + '/v1/events')
  assert.equal(list.headers.get('LLAP-Media'), null)
  assert.equal(a.access.media, undefined)
  assert.equal((await a.access.request(s.base + '/v1/media', { method: 'POST' })).status, 404)
})
