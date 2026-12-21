// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Reproducible, local-only group workload. The relay runs in a separate
// process so signing, reading and generating the fixture don't count as
// hosting. All profile keys are disposable and stay in memory.
import { strict as assert } from 'node:assert'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir, hostname } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { identity, encode } from '../protocol/events.js'
import { Network } from '../protocol/network.js'
import { prepareMail, prepareFileMail } from '../protocol/mail.js'
import { relay } from '../protocol/relay.js'
import { RelayAccess } from '../protocol/relay-access.js'

const MiB = 1048576
const compact = process.env.COMPACT === '1'
const round = (n) => Math.round(n * 10) / 10
const options = {
  maxMediaBytes: 64 * MiB,
  mediaDays: 90,
  pushContact: 'https://test.invalid/',
  pushRequest: () => {
    throw Error('No push provider in this test.')
  },
}
async function serve() {
  const [file, people] = await once(process, 'message').then(([m]) => m)
  const start = performance.now()
  let service
  const server = createServer((req, res) => service.handle(req, res))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  service = await relay(file, { ...options, accessOrigin: base })
  function report() {
    const usage = process.resourceUsage()
    const { pageCacheBytes, pageHits } = service.stats()
    const { rss, heapUsed } = process.memoryUsage()
    return {
      rssMiB: round(rss / MiB),
      heapMiB: round(heapUsed / MiB),
      peakMiB: round(usage.maxRSS / 1024),
      pageCacheBytes,
      pageHits,
      cpuMs: round((usage.userCPUTime + usage.systemCPUTime) / 1000),
    }
  }
  process.send({
    base,
    bootMs: round(performance.now() - start),
    initial: report(),
    invitations: Array.from({ length: people }, () => service.access.issue()),
  })
  process.on('message', (m) => {
    if (m === 'measure') process.send(report())
    else if (m === 'stop') {
      service.close()
      server.closeAllConnections()
      server.close(() => process.disconnect())
    }
  })
  process.once('disconnect', () => {
    if (server.listening) process.exit(1)
  })
}

async function seed(db, days, people) {
  const net = new Network()
  const keys = await Promise.all(Array.from({ length: people }, () => identity()))
  const group = keys.map((w) => w.id)
  const day = 86400000
  const first = Date.now() - days * day - 10000
  // Only the public log and separate ciphertext are reproduced. The fixture
  // deliberately does not model private browser preferences or media decoding.
  db.exec('CREATE TABLE log(n INTEGER PRIMARY KEY,id TEXT UNIQUE,wire TEXT NOT NULL); BEGIN')
  const add = db.prepare('INSERT INTO log(n,id,wire) VALUES(?,?,?)')
  let bytes = 0
  async function write(key, body, time = first) {
    const wire = await net.make(key, body, time)
    const event = await net.ingest(wire)
    const text = JSON.stringify(wire)
    add.run(net.events.size, event.id, text)
    bytes += Buffer.byteLength(text)
    return event.id
  }
  for (const [i, key] of keys.entries()) {
    await write(key, { type: 'profile', name: 'Person ' + i, bio: '', box: key.box })
    if (i) {
      for (const [p, q] of [
        [keys[0], key],
        [key, keys[0]],
      ])
        await write(p, { type: 'meet', to: q.id, epoch: [] })
    }
  }
  const image = new Uint8Array(120 * 1024)
  image.set([255, 216, 255])
  image.set([255, 217], image.length - 2)
  const samples = []
  // Generate the same kinds of signed and sealed messages used on the wire.
  // A fixed fixture origin keeps the test independent of the loopback port.
  const media = {
    group: 'Weekend friends',
    mode: 'photo',
    mime: 'image/jpeg',
    text: 'Today',
    alt: 'A scenic place',
    data: encode(image),
  }
  const itemsPerDay = 43
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < itemsPerDay; i++) {
      const key = keys[(d * itemsPerDay + i) % keys.length]
      const time = first + d * day + i * 1800000
      if (i >= 40) {
        const { body, upload } = await prepareFileMail(
          net,
          key,
          group,
          media,
          undefined,
          'https://test.invalid',
          90,
        )
        const id = await write(key, body, time)
        if (d >= days - 90)
          samples.push({ id, time, cipher: Buffer.from(upload.cipher, 'base64url') })
      } else {
        const text =
          i % 4 === 0
            ? 'An article for later. https://example.org/tech/latest?q=' + d + '#story'
            : 'This sounds interesting!'
        await write(
          key,
          await prepareMail(net, key, group, { mode: 'message', text, group: 'Weekend friends' }),
          time,
        )
      }
    }
  }
  db.exec('COMMIT')
  return { net, keys, group, samples, bytes }
}

async function main() {
  const days = Number(process.argv[2] ?? 90),
    people = Number(process.argv[3] ?? 6)
  if (
    !Number.isInteger(days) ||
    days < 0 ||
    days > 180 ||
    !Number.isInteger(people) ||
    people < 3 ||
    people > 8
  )
    throw Error('Choose 0–180 days and 3–8 profiles.')
  const dir = await mkdtemp(join(tmpdir(), 'llap-profile-'))
  let child
  try {
    const file = join(dir, 'group.sqlite')
    const db = new DatabaseSync(file)
    const { net, keys, group, samples, bytes } = await seed(db, days, people)
    db.close()
    // Initialize the media schema using the reference store without starting
    // a network listener or exposing an invitation.
    const { mediaStore } = await import('../protocol/media-store.js')
    const files = new DatabaseSync(file)
    const media = mediaStore(files, net, { ...options, accessOrigin: 'https://test.invalid' })
    for (const { id, cipher } of samples) media.save({ id }, cipher, () => {})
    media.close()
    files.close()
    const actors = []
    child = fork(new URL(import.meta.url), ['host'], {
      execArgv: compact ? ['--max-old-space-size=80', '--max-semi-space-size=4'] : [],
    })
    const receive = () =>
      new Promise((resolve, reject) => {
        const failed = () => reject(Error('Relay exited during workload.'))
        child.once('exit', failed)
        child.once('message', (msg) => {
          child.off('exit', failed)
          resolve(msg)
        })
      })
    const boot = receive()
    child.send([file, people])
    const { base, bootMs, initial, invitations } = await boot
    const measure = () => {
      const p = receive()
      child.send('measure')
      return p
    }
    for (const [i, key] of keys.entries()) {
      const access = new RelayAccess(base, key)
      await access.connect(invitations[i])
      const stream = await access.request(base + '/v1/updates')
      await stream.body.getReader().read()
      actors.push(access)
    }
    const online = await measure()
    const catchUp = async (access) => {
      let after = 0,
        next = 0,
        requests = 0
      do {
        const response = await access.request(base + '/v1/events?after=' + after)
        assert.equal(response.status, 200)
        const page = await response.json()
        requests++
        next = page.next
        assert.equal(page.previous, net.checkpoints[after - 1] ?? null)
        assert.equal(page.tip, net.checkpoints[next - 1] ?? null)
        assert.equal(next, after + page.events.length)
        after = next
        if (!page.more) break
      } while (true)
      assert.equal(next, net.events.size)
      return requests
    }
    const start = performance.now()
    const reads = await Promise.all(actors.map(catchUp))
    const catchUpMs = round(performance.now() - start)
    const afterRead = await measure()
    if (samples.length) {
      const id = samples.at(-1).id
      for (const a of actors)
        assert.equal((await a.readMedia(id)).length, Math.ceil(((120 * 1024 + 16) * 4) / 3))
    }
    const sent = await net.make(
      keys[0],
      await prepareMail(net, keys[0], group, {
        mode: 'message',
        text: 'One more message',
        group: 'Weekend friends',
      }),
    )
    const post = await actors[0].request(base + '/v1/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sent),
    })
    assert.equal(post.status, 200)
    await net.ingest(sent, true)
    assert.equal((await post.json()).id, net.heads.get(keys[0].id))
    const end = await measure()
    for (const a of actors) a.close()
    console.log(
      JSON.stringify({
        host: hostname(),
        runtime: process.version,
        compact,
        days,
        people,
        events: net.events.size - 1,
        historyMiB: round(bytes / MiB),
        diskMiB: round((await stat(file)).size / MiB),
        bootMs,
        initial,
        online,
        catchUpMs,
        reads: reads.reduce((a, b) => a + b),
        readCpuMs: round(afterRead.cpuMs - online.cpuMs),
        afterRead,
        end,
      }),
    )
  } finally {
    if (child?.connected) {
      const end = once(child, 'exit')
      child.send('stop')
      await end
    }
    await rm(dir, { force: true, recursive: true })
  }
}
if (process.argv[2] === 'host' && process.send) await serve()
else await main()
