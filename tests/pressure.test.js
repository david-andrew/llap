// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { service } from './service.js'
import { identity, encode } from '../protocol/events.js'
import { prepareMail, prepareFileMail, openMail } from '../protocol/mail.js'
import { grantDevice, revokeDevice } from '../protocol/devices.js'
import { RelayAccess, RelayDenied, readServiceStatus } from '../protocol/relay-access.js'
import { relaySettings } from '../protocol/capacity.js'
import { pressure } from '../protocol/pressure.js'
import { Network, sync } from '../protocol/network.js'

const day = 86400000,
  MiB = 1048576
const post = (text) => ({ type: 'post', text, topic: '', place: '' })
const submit = (value) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(value),
})
const sample = {
  v: 1,
  level: 'normal',
  reason: null,
  lasting: false,
  recovering: false,
  days: null,
  contact: null,
}
const clear = { disk: 4 * 1024 * MiB, memory: 300 * MiB, cpu: 0, lag: 0, heap: 0.3 }
const small = { mode: 'message', text: 'Is everybody here?' }
function controls() {
  let now = Date.now(),
    metrics = clear
  return {
    options: { now: () => now, sampleResources: () => metrics },
    set(site, values, count = 1) {
      metrics = { ...clear, ...values }
      for (let i = 0; i < count; i++) site.r.checkResources()
    },
    advance: (ms) => {
      now += ms
    },
  }
}

test('a status report is bounded, advisory and has no free-form instructions', async () => {
  const contact = (await identity()).id
  const status = { ...sample, level: 'light', reason: 'memory', contact, days: 8 }
  assert.deepEqual(readServiceStatus(JSON.stringify(status)), status)
  assert.ok(Object.isFrozen(readServiceStatus(JSON.stringify(status))))
  for (const value of [
    null,
    undefined,
    '{',
    ' '.repeat(225) + JSON.stringify(sample),
    '{"v":1,' + JSON.stringify(status).slice(1),
    ...[
      { level: 'ok' },
      { reason: 'broken' },
      { reason: null },
      { v: 2 },
      { contact: 'someone' },
      { lasting: 'yes' },
      { days: -1 },
      { days: 31 },
      { days: 1.1 },
      { url: 'https://example.org' },
      { level: 'normal', reason: null, recovering: true },
    ].map((o) => JSON.stringify({ ...status, ...o })),
  ])
    assert.equal(readServiceStatus(value), undefined)
  assert.deepEqual(relaySettings({ MEMORY_MIB: '155' }), { memoryMiB: 155 })
  for (const input of ['0', 'a', '-1', '1.2', 'NaN'])
    assert.throws(() => relaySettings({ MEMORY_MIB: input }))
})

test('short spikes disappear, persistent problems ease one step at a time and local numbers stay local', async (t) => {
  const c = controls()
  const s = await service(t, null, c.options)
  const { me, access } = await s.fresh()
  const url = s.base + '/v1/events'
  assert.equal((await fetch(url)).headers.get('LLAP-Service'), null)
  const inspect = async (level, reason = null, lasting = false, recovering = false) => {
    const response = await access.request(url)
    assert.match(response.headers.get('Access-Control-Expose-Headers'), /LLAP-Service/)
    assert.deepEqual(access.service, { ...sample, level, reason, lasting, recovering })
    assert.equal((await response.json()).next, s.r.net.events.size)
    assert.equal(s.r.stats().serviceLevel, level)
  }
  await inspect('normal')
  c.set(s, { lag: 980 })
  await inspect('normal')
  c.set(s, {})
  c.set(s, { cpu: 0.68 }, 2)
  await inspect('busy', 'slow')
  c.set(s, { memory: 50 * MiB }, 2)
  c.advance(120001)
  c.set(s, { memory: 50 * MiB })
  await inspect('light', 'memory', true)
  assert.equal(s.r.stats().availableMemoryBytes, 50 * MiB)
  assert.ok(!JSON.stringify(s.r.stats()).includes(me.id))
  c.set(s, { memory: 25 * MiB })
  await inspect('chat', 'memory', true)
  c.set(s, { disk: 9 * MiB })
  await inspect('safety', 'disk', true)
  c.set(s, {}, 5)
  await inspect('safety', 'disk', true, true)
  c.set(s, {})
  await inspect('chat', 'disk', true, true)
  c.set(s, {}, 6)
  await inspect('light', 'disk', true, true)
  c.set(s, {}, 12)
  await inspect('normal')
  access.close()
  assert.equal(access.service, undefined)
})

test(
  'busy groups share one opt-in help contact and see recovery without polling or new messages',
  { timeout: 10000 },
  async (t) => {
    const c = controls()
    const s = await service(t, null, c.options)
    const a = await s.fresh(s.r.access.issue({ host: true }))
    const b = await s.fresh()
    const d = await s.fresh(s.r.access.issue({ host: true }))
    const ready = Promise.withResolvers(),
      events = new EventEmitter()
    let count = 0
    const watch = b.access.watch(
      (n) => {
        count++
        ready.resolve(n)
      },
      (err) => events.emit('error', err ?? Error('Stream paused.')),
      (status) => events.emit('status', status),
    )
    t.after(() => watch.close())
    assert.equal(await ready.promise, 3)
    assert.equal(b.access.service.contact, null)
    assert.equal((await fetch(s.base + '/v1/contact', submit({ listed: true }))).status, 401)
    assert.equal(
      (await b.access.request(s.base + '/v1/contact', submit({ listed: true }))).status,
      403,
    )
    await assert.rejects(b.access.setContact(true), RelayDenied)
    const change = async (action, expected) => {
      const reported = once(events, 'status')
      await action()
      const [actual] = await reported
      const { incident, seen, ...rest } = actual
      if (expected.level !== 'normal') {
        assert.match(incident, /^[a-f0-9]{16}$/)
        assert.equal(seen, false)
      }
      assert.deepEqual(rest, expected)
    }
    const named = { ...sample, contact: a.me.id }
    await change(() => a.access.setContact(true), named)
    assert.deepEqual(a.access.service, named)
    await assert.rejects(d.access.setContact(true), RelayDenied)
    assert.equal(
      (await a.access.request(s.base + '/v1/contact', submit({ listed: true, owner: b.me.id })))
        .status,
      403,
    )
    await change(() => c.set(s, { disk: 200 * MiB }), { ...named, level: 'light', reason: 'disk' })
    await change(() => c.set(s, {}), { ...named, level: 'light', reason: 'disk', recovering: true })
    await change(() => c.set(s, {}, 5), {
      ...named,
      level: 'busy',
      reason: 'disk',
      recovering: true,
    })
    await change(() => c.set(s, {}, 6), named)
    await change(() => a.access.setContact(false), sample)
    assert.equal(s.r.net.events.size, 3)
    assert.equal(count, 1)
    assert.equal(s.requests.filter(([method]) => method === 'GET').length, 1)
    watch.close()
    await a.access.setContact(true)
    await s.restart()
    const read = async () => (await b.access.request(s.base + '/v1/events')).json()
    await read()
    assert.deepEqual(b.access.service, named)
    assert.ok(!JSON.stringify(s.r.stats()).includes(a.me.id))
    assert.ok(s.r.access.revoke(a.me.id))
    s.r.checkResources()
    await read()
    assert.deepEqual(b.access.service, sample)
  },
)

test('new uploads pause first, short mail still arrives and safety changes survive severe pressure', async (t) => {
  const c = controls()
  const s = await service(t, null, { ...c.options, maxMediaBytes: MiB })
  const a = await s.fresh(s.r.access.issue({ host: true })),
    b = await s.fresh()
  const send = (body) => s.publish(a.access, a.me, body)
  const put = async (body) => {
    const r = await send(body)
    assert.equal(r.status, 200)
    return (await r.json()).id
  }
  for (const [from, to] of [
    [a, b],
    [b, a],
  ])
    assert.equal(
      (await s.publish(from.access, from.me, { type: 'meet', to: to.me.id, epoch: [] })).status,
      200,
    )
  const members = [a.me.id, b.me.id]
  const photo = {
    mode: 'photo',
    mime: 'image/jpeg',
    alt: 'A hill',
    text: 'View',
    data: encode(Uint8Array.from([255, 216, 255, ...new Uint8Array(28), 255, 217])),
  }
  async function prepare() {
    const { body, upload } = await prepareFileMail(
      s.r.net,
      a.me,
      members,
      photo,
      undefined,
      s.base,
      90,
    )
    return { event: await s.r.net.make(a.me, body), ...upload }
  }
  const upload = (item) => a.access.request(s.base + '/v1/media', submit(item))
  const first = await prepare()
  const sent = await upload(first)
  const original = await sent.json()
  const postId = await put(post('Picnic'))
  const other = await identity()
  const grant = await put(grantDevice(other.id, other.box))
  const unused = await a.access.invite()
  const before = s.r.net.tip
  c.set(s, { disk: 140 * MiB })
  assert.equal((await upload(first)).status, 200)
  assert.equal(await b.access.readMedia(original.id), first.cipher)
  const busy = async (response) => {
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('Retry-After'), '15')
    assert.equal((await response.json()).code, 'relay-busy')
  }
  await busy(await upload(await prepare()))
  await busy(await send({ ...post('Balloons'), image: 'data:image/jpeg;base64,AAAA' }))
  await busy(await a.access.request(s.base + '/v1/invitations', submit({})))
  assert.equal(s.r.net.tip, before)
  assert.equal(s.r.stats().mediaFiles, 1)
  const earlier = await s.fresh(unused)
  earlier.access.close()
  await put(post('Small update'))
  c.set(s, { disk: 45 * MiB })
  await busy(await send(post('Can wait')))
  const message = await put(await prepareMail(s.r.net, a.me, members, small))
  assert.deepEqual(await openMail(s.r.net, b.me, s.r.net.events.get(message)), small)
  const reader = new Network()
  await sync(reader, s.base, 0, undefined, { request: b.access.request })
  assert.equal(reader.tip, s.r.net.tip)
  c.set(s, { disk: 12 * MiB })
  await busy(await send(await prepareMail(s.r.net, a.me, members, small)))
  await put({ type: 'remove', parent: postId })
  await put(revokeDevice(s.r.net, grant))
  await put({ type: 'report', to: b.me.id, reason: null })
  await put({ type: 'cut', to: b.me.id, block: true })
  assert.equal(s.r.net.canMessage(a.me.id, b.me.id), false)
  assert.equal(s.r.stats().pressureStops, 5)
  c.set(s, {}, 24)
  await put(post('Back to normal'))
  assert.ok(await a.access.invite())
})

test('history estimates require at least three days of local counts and survive a restart', async (t) => {
  const c = controls()
  const s = await service(t, null, { ...c.options, maxRecords: 100 })
  const a = await s.fresh()
  for (let i = 1; i < 14; i++)
    assert.equal((await s.publish(a.access, a.me, post('Message ' + i))).status, 200)
  c.advance(day * 3 - 1)
  c.set(s, {})
  assert.equal(s.r.stats().historyDays, null)
  c.advance(1)
  c.set(s, {})
  assert.equal(s.r.stats().historyDays, 18)
  await s.restart()
  assert.equal(s.r.stats().historyDays, 18)
  for (let i = 0; i < 18; i++) {
    c.advance(day)
    c.set(s, {})
  }
  assert.equal(s.r.stats().historyDays, null)
  const db = new DatabaseSync(s.file)
  assert.ok(db.prepare('SELECT count(*) n FROM relay_usage').get().n <= 15)
  db.close()
})

test('too many simultaneous readers, writes or subscriptions trigger the same gradual policy', () => {
  const db = new DatabaseSync(':memory:')
  const usage = {
    records: 0,
    ordinaryRecords: 1000,
    ordinaryBytes: 100000,
    historyBytes: 0,
    readers: 0,
    subscribers: 0,
    inFlight: 0,
  }
  let reading = clear
  const watcher = pressure(
    db,
    ':memory:',
    { sampleResources: () => reading },
    () => usage,
    () => {},
  )
  try {
    for (const [key, value, level] of [
      ['readers', 11, 'busy'],
      ['inFlight', 13, 'light'],
      ['subscribers', 249, 'chat'],
    ]) {
      usage[key] = value
      watcher.check()
      watcher.check()
      assert.equal(watcher.status.level, level)
      assert.equal(watcher.status.reason, 'traffic')
    }
    Object.assign(usage, { readers: 0, inFlight: 0, subscribers: 0, records: 960 })
    for (let i = 0; i < 18; i++) watcher.check()
    assert.equal(watcher.status.reason, 'history')
    assert.equal(watcher.status.level, 'light')
    assert.equal(watcher.policy().light, true)
    usage.records = 1000
    watcher.update()
    assert.equal(watcher.policy().safety, true)
    usage.records = 0
    watcher.update()
    assert.equal(watcher.status.level, 'normal')
    reading = { ...clear, heap: 0.84 }
    watcher.check()
    watcher.check()
    assert.equal(watcher.status.level, 'light')
  } finally {
    watcher.close()
    db.close()
  }
})

test('only the volunteer can acknowledge the current problem, and a worsening issue needs a new check', async (t) => {
  const c = controls()
  const s = await service(t, null, c.options)
  const a = await s.fresh(s.r.access.issue({ host: true })),
    b = await s.fresh(s.r.access.issue({ host: true }))
  await a.access.setContact(true)
  const refresh = async (actor) => {
    await (await actor.access.request(s.base + '/v1/events')).json()
    return actor.access.service
  }
  c.set(s, { disk: 190 * MiB })
  const first = await refresh(a)
  assert.equal(first.seen, false)
  assert.ok(first.incident)
  await assert.rejects(b.access.acknowledge(first.incident), RelayDenied)
  assert.equal(
    (await b.access.request(s.base + '/v1/contact', submit({ seen: first.incident }))).status,
    403,
  )
  assert.equal((await refresh(a)).seen, false)
  await a.access.acknowledge(first.incident)
  assert.equal((await refresh(b)).seen, true)
  c.advance(2 * 3600000 + 1)
  c.set(s, { disk: 190 * MiB })
  assert.equal((await refresh(a)).seen, false)
  await a.access.acknowledge(first.incident)
  c.set(s, { disk: 44 * MiB })
  assert.equal((await refresh(b)).seen, false)
  assert.notEqual(b.access.service.incident, first.incident)
  await assert.rejects(a.access.acknowledge(first.incident), RelayDenied)
  await refresh(a)
  await a.access.acknowledge(a.access.service.incident)
  assert.ok((await refresh(b)).seen)
  await a.access.setContact(false)
  assert.equal((await refresh(b)).incident, undefined)
  assert.equal(s.r.net.events.size, 2)
})

test('a full disk keeps unused invitations intact and failed storage never acknowledges a write', async (t) => {
  const c = controls()
  const s = await service(t, null, c.options)
  const a = await s.fresh()
  const invitation = s.r.access.issue()
  const b = await identity(),
    access = new RelayAccess(s.base, b)
  c.set(s, { disk: 10 * MiB })
  await assert.rejects(access.connect(invitation))
  assert.equal(s.r.access.enrolled(b.id, null), false)
  c.set(s, {}, 24)
  await access.connect(invitation)
  assert.equal(s.r.access.enrolled(b.id, null), true)
  const db = new DatabaseSync(s.file)
  t.after(() => db.close())
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON log BEGIN SELECT RAISE(ABORT,'busy'); END")
  for (let i = 0; i < 3; i++)
    assert.equal((await s.publish(a.access, a.me, post('Test'))).status, 503)
  assert.equal(s.r.stats().writeErrors, 3)
  assert.equal(s.r.stats().serviceLevel, 'safety')
  assert.equal(s.r.stats().serviceReason, 'storage')
  db.exec('DROP TRIGGER fail')
  assert.equal((await s.publish(a.access, a.me, post('Test'))).status, 503)
  assert.equal(s.r.net.events.size, 1)
  c.advance(31000)
  c.set(s, {})
  assert.equal(s.r.stats().serviceLevel, 'busy')
  assert.equal((await s.publish(a.access, a.me, post('Test'))).status, 200)
  assert.equal(s.r.stats().serviceLevel, 'normal')
})

test(
  'parallel catch-up backs off when busy, keeping the latest changes available',
  { timeout: 12000 },
  async (t) => {
    const c = controls()
    const s = await service(t, null, c.options)
    const a = await s.fresh()
    for (let i = 0; i < 10; i++) await s.publish(a.access, a.me, post('History ' + i))
    c.set(s, { disk: 50 * MiB })
    const cursor = s.r.net.events.size
    const pending = Array.from({ length: 7 }, () => a.access.request(s.base + '/v1/events?after=0'))
    const response = await a.access.request(s.base + '/v1/events?after=' + cursor)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).next, cursor)
    const pages = await Promise.all(pending)
    for (const p of pages) {
      assert.equal(p.status, 200)
      assert.equal((await p.json()).next, cursor)
    }
    assert.ok(s.r.stats().peakReaders <= 5)
    assert.ok(s.r.stats().pressureStops > 0)
    assert.equal(s.r.stats().readers, 0)
  },
)

test('the real memory probe responds to an operator soft limit without exhausting the machine', async (t) => {
  const s = await service(t, null, { memoryMiB: 1 })
  s.r.checkResources()
  assert.equal(s.r.stats().serviceLevel, 'chat')
  assert.equal(s.r.stats().serviceReason, 'memory')
  assert.ok(s.r.stats().availableDiskBytes > 0)
  const { access, me } = await s.fresh()
  assert.equal((await s.publish(access, me, post('Test'))).status, 503)
  await (await access.request(s.base + '/v1/events')).json()
  assert.equal(access.service.level, 'chat')
})
