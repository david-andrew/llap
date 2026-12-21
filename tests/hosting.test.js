// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  statSync,
  existsSync,
  mkdtempSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { home, defaults, paths, config } from '../examples/hosting/config.mjs'
import { checkAddress } from '../examples/hosting/check.mjs'
import { snapshot } from '../examples/hosting/snapshots.mjs'
import { reviewAccess } from '../examples/hosting/review.mjs'
import { RelayAccess, readRelayInvitation } from '../protocol/relay-access.js'
import { Network, sync } from '../protocol/network.js'
import { identity, decode, encode } from '../protocol/events.js'
import { prepareFileMail, openFileMail } from '../protocol/mail.js'
import { fingerprint, displayWords, wordList } from '../protocol/words.js'

const command = fileURLToPath(new URL('../examples/host.mjs', import.meta.url))
const words = (tip, language = 'english') =>
  displayWords(
    fingerprint(decode(tip)),
    wordList(readFileSync(new URL('../words/' + language + '.txt', import.meta.url), 'utf8')),
  ).join(' ')
const linux = { skip: !process.getuid, timeout: 40000 }
const noop = () => {}
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'llap-home-'))
  const mask = process.umask(0o077)
  t.after(() => {
    process.umask(mask)
    rmSync(root, { recursive: true, force: true })
  })
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const env = { LANG: 'C', LLAP_HOME: join(root, 'private'), PORT: String(port), TMPDIR: root }
  const group = home(true, env)
  const run = (dir, ...args) =>
    spawnSync(process.execPath, [command, ...args, '--local'], {
      env: { ...env, LLAP_HOME: dir },
      timeout: 15000,
      encoding: 'utf8',
    })
  const ok = (dir, ...args) => {
    const value = run(dir, ...args)
    assert.equal(value.status, 0, value.stderr)
    return value.stdout
  }
  const fail = (dir, ...args) => {
    const value = run(dir, ...args)
    assert.equal(value.status, 1, value.stderr)
    return value.stderr
  }
  const children = new Set()
  async function launch(path = group) {
    const child = spawn(process.execPath, [command, 'start', '--local'], {
      env: { ...env, LLAP_HOME: path.dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    children.add(child)
    const ready = Promise.withResolvers()
    let output = ''
    const log = (chunk) => {
      output += chunk
      if (output.includes('Keep it out of public') || output.includes('organizer has joined.'))
        ready.resolve()
      else if (output.includes('No new link')) ready.reject(Error('First check failed.'))
    }
    child.stdout.on('data', log)
    child.stderr.on('data', log)
    const exit = once(child, 'exit')
    exit.then(() => {
      children.delete(child)
      ready.reject(
        Error('Service stopped during setup. ' + output.replace(/llap:join:\S+/g, '[private]')),
      )
    })
    await ready.promise
    return {
      output: () => output,
      async stop() {
        child.kill('SIGTERM')
        assert.deepEqual(await exit, [0, null])
      },
    }
  }
  t.after(async () => {
    for (const child of children) {
      const stopped = once(child, 'exit')
      child.kill('SIGTERM')
      await stopped
    }
  })
  return { env, root, port, group, ok, fail, launch, base: 'http://127.0.0.1:' + port }
}

const link = (group) => new URL(readFileSync(group.invitation, 'utf8').trim())
const invitation = (group) => readRelayInvitation(link(group).hash.slice(1))
const post = (v) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(v),
})

test(
  'a practice host is private, checks its actual address, replaces unused links and cannot start twice',
  linux,
  async (t) => {
    const { env, group, ok, fail, launch, base, root } = await fixture(t)
    assert.notEqual(
      home(true, { XDG_DATA_HOME: root }).dir,
      home(false, { XDG_DATA_HOME: root }).dir,
    )
    const app = await launch()
    const before = invitation(group)
    assert.equal(before.origin, base)
    assert.equal(link(group).origin, 'http://127.0.0.1:3020')
    assert.equal(statSync(group.dir).mode & 0o777, 0o700)
    for (const name of [group.file, group.settings, group.invitation])
      assert.equal(statSync(name).mode & 0o777, 0o600)
    assert.equal((await fetch(base + '/v1/events')).status, 401)
    await assert.rejects(checkAddress(config(group, true), 'f'.repeat(32)), /different service/)
    assert.match(fail(group.dir, 'start'), /already running/)
    assert.match(ok(group.dir, 'check'), /checks passed/)
    assert.doesNotMatch(app.output(), /llap:join:/)
    const output = ok(group.dir, 'renew')
    const after = invitation(group)
    assert.notEqual(before.code, after.code)
    assert.ok(![before.code, after.code].some((x) => (output + app.output()).includes(x)))
    const key = await identity()
    const access = new RelayAccess(base, key)
    await assert.rejects(access.connect(before))
    await access.connect(after)
    assert.equal(access.canInvite, true)
    assert.match(ok(group.dir, 'check'), /organizer has joined/)
    assert.match(fail(group.dir, 'renew'), /already joined/)
    const slot = await (await access.request(base + '/v1/events')).json()
    assert.equal(slot.next, 0)
    await app.stop()
    const next = await launch()
    assert.equal(existsSync(group.invitation), false)
    await new RelayAccess(base, key).connect()
    await next.stop()
    assert.throws(() => config(group, false), /secure HTTPS/)
    chmodSync(group.dir, 0o755)
    assert.match(fail(group.dir, 'check'), /private folder/)
    chmodSync(group.dir, 0o700)
    unlinkSync(group.file)
    assert.match(fail(group.dir, 'start'), /missing/)
    assert.equal(existsSync(group.file), false)
    assert.throws(() => defaults('https://example.org/extra', false, env))
    assert.throws(() => defaults('https://302.social', false, env))
    assert.throws(() => defaults('http://example.org', false, env))
    assert.throws(() => defaults('https://relay.example', false, { ...env, MAX_RECORDS: '30000' }))
    assert.equal(defaults('https://relay.example/', false, env).origin, 'https://relay.example')
    assert.equal(defaults('https://relay.example', false, env).maxMediaBytes, 67108864)
  },
)

test(
  'a live backup contains the committed group, restores offline and needs current words and individual access review',
  linux,
  async (t) => {
    const { root, group, ok, fail, base, launch } = await fixture(t)
    const app = await launch()
    const net = new Network()
    const endpoint = base + '/v1/events'
    async function send({ me, access }, body, upload) {
      const event = await net.make(me, body)
      const res = await access.request(
        upload ? base + '/v1/media' : endpoint,
        post(upload ? { event, ...upload } : event),
      )
      assert.equal(res.status, 200)
      const accepted = await net.ingest(event)
      assert.equal((await res.json()).id, accepted.id)
      return accepted.id
    }
    async function person(code, name) {
      const me = await identity()
      const access = new RelayAccess(base, me)
      await access.connect(code)
      const actor = { me, access }
      await send(actor, { type: 'profile', box: me.box, name, bio: '' })
      return actor
    }
    const a = await person(invitation(group), 'Organizer A')
    const b = await person(await a.access.invite(), 'Friend B')
    const c = await person(await a.access.invite(), 'Former member C')
    await a.access.setContact(true)
    const guest = await a.access.invite()
    for (const [from, to] of [
      [a, b],
      [b, a],
    ])
      await send(from, { type: 'meet', to: to.me.id, epoch: [] })
    const photo = {
      mode: 'photo',
      mime: 'image/jpeg',
      alt: 'A hill',
      text: 'hello',
      data: encode(Uint8Array.from([255, 216, 255, ...new Uint8Array(28), 255, 217])),
    }
    const { body, upload } = await prepareFileMail(
      net,
      a.me,
      [a.me.id, b.me.id],
      photo,
      undefined,
      base,
      90,
    )
    const photoId = await send(a, body, upload)
    const backup = join(root, 'snapshot')
    const other = paths(join(root, 'restored'))
    const output = ok(group.dir, 'backup', backup)
    assert.ok(![guest.code, a.me.id, b.me.id, c.me.id, net.tip].some((x) => output.includes(x)))
    assert.match(output, /6 signed changes/)
    assert.match(fail(group.dir, 'backup', backup), /not be replaced/)
    assert.match(ok(group.dir, 'verify', backup), /6 signed changes/)
    assert.match(fail(group.dir, 'restore', backup), /empty/)
    await app.stop()
    assert.match(ok(other.dir, 'restore', backup), /offline/)
    assert.match(fail(other.dir, 'start'), /recovery review/)
    const reviewed = JSON.parse(readFileSync(other.review, 'utf8'))
    assert.equal(reviewed.tip, net.tip)
    assert.equal(reviewed.origin, base)
    const db = new DatabaseSync(other.file)
    assert.equal(db.prepare('SELECT count(*) AS n FROM admissions WHERE active=1').get().n, 0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM invitations').get().n, 0)
    db.close()
    const resume = (ask) => snapshot('resume', other, true, null, noop, ask)
    await assert.rejects(
      resume(async () => words(encode(new Uint8Array(32)))),
      /did not match/,
    )
    const respond = (exclude) => async (q) => {
      if (q.includes('History check')) return words(net.tip)
      if (q.includes('Allow this profile') && q.includes(exclude)) return 'no'
      return 'yes'
    }
    await assert.rejects(resume(respond('Organizer A')), /organizer/)
    assert.match(fail(other.dir, 'start'), /recovery review/)
    await resume(respond('Former member C'))
    const running = await launch(other)
    const client = new RelayAccess(base, b.me)
    await client.connect()
    const restored = new Network()
    await sync(restored, base, 0, undefined, { request: client.request })
    assert.equal(restored.tip, net.tip)
    assert.equal(client.service.contact, null)
    assert.deepEqual(
      await openFileMail(restored, b.me, restored.events.get(photoId), null, client),
      photo,
    )
    await new RelayAccess(base, a.me).connect()
    await assert.rejects(new RelayAccess(base, c.me).connect())
    await assert.rejects(new RelayAccess(base, await identity()).connect(guest))
    assert.equal(existsSync(other.invitation), false)
    assert.equal(existsSync(other.review), false)
    await running.stop()
    assert.match(ok(group.dir, 'verify', backup), /6 signed changes/)
    writeFileSync(join(backup, 'settings.json'), '{}')
    assert.match(fail(other.dir, 'verify', backup), /changed/)
    assert.equal(existsSync(other.file), true)
  },
)

test(
  'a comparison accepts alternate languages and the letter groups and stops without consent',
  linux,
  async () => {
    const tip = encode(new Uint8Array(32).fill(163))
    const review = { tip, origin: 'https://relay.example', records: 2, people: [] }
    for (const language of ['spanish', 'italian', 'korean', 'english']) {
      const value =
        language === 'english'
          ? fingerprint(decode(tip)).hex.match(/.{4}/g).join(' ')
          : words(tip, language)
      const result = await reviewAccess(
        review,
        async (q) => (q.includes('History check') ? value : 'yes'),
        language,
      )
      assert.equal(result.size, 0)
    }
    await assert.rejects(
      reviewAccess(review, async (q) => (q.includes('History check') ? words(tip) : 'no')),
      /stopped/,
    )
  },
)
