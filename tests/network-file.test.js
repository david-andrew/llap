// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm, truncate } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileReader } from '../examples/network-file.js'
import { configuredClub, createClub } from '../examples/club/server.js'
import { networkFile, networkPin } from '../protocol/network-file.js'
import { maxBundleBytes, utf } from '../protocol/codec.js'
import { identity } from '../protocol/events.js'
import { answerRequest } from '../protocol/membership.js'
import { connectionCheck } from '../protocol/connection.js'
import { Network } from '../protocol/network.js'
import { pack } from '../protocol/transfer.js'

const origin = 'https://garden.example'
async function prepare(t) {
  const dir = await mkdtemp(join(tmpdir(), 'llap-file-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, '302-update.llap')
  const root = await identity(),
    applicant = await identity(),
    net = new Network()
  for (const who of [root, applicant])
    await net.ingest(
      await net.make(who, { type: 'profile', name: 'Walker', box: who.box, bio: '' }),
    )
  for (const [from, to] of [
    [root, applicant],
    [applicant, root],
  ])
    await net.ingest(await net.make(from, { type: 'meet', to: to.id, epoch: [] }))
  const bytes = async (who = root) => utf(JSON.stringify(await pack(net, who)))
  const pin = { root: root.id, tip: net.tip, until: Date.now() + 60000 }
  const raw = await bytes()
  await writeFile(file, raw)
  const check = async (source) => {
    const c = connectionCheck(origin, { root: root.id })
    return (await c.check(await answerRequest(applicant, c.request), source)).allowed
  }
  const cut = async () =>
    net.ingest(await net.make(root, { type: 'cut', to: applicant.id, block: true }))
  return { file, dir, root, applicant, net, pin, raw, bytes, check, cut }
}

test('an operator-selected file checks its sender, checkpoint and bytes on each use without falling back', async (t) => {
  const { file, dir, applicant, net, pin, bytes, raw, check, cut } = await prepare(t)
  const source = fileReader(file, JSON.stringify(pin))
  assert.equal(await check(source), true)
  ;(await source()).edges.clear()
  assert.equal(await check(source), true)
  await writeFile(file, await bytes(applicant))
  await assert.rejects(check(source), /checkpoint/)
  await writeFile(file, raw.subarray(0, raw.length - 1))
  await assert.rejects(check(source))
  await writeFile(file, raw)
  await cut()
  // There is no way to learn a later block from an earlier file.
  assert.equal(await check(source), true)
  await writeFile(file, await bytes())
  await assert.rejects(check(source), /checkpoint/)
  assert.equal(await check(fileReader(file, { ...pin, tip: net.tip })), false)
  await truncate(file, maxBundleBytes + 1)
  await assert.rejects(check(source), /24 MiB/)
  await rm(file)
  await assert.rejects(check(source), /ENOENT/)
  await assert.rejects(fileReader(dir, pin)(), /signed update/)
})
test('pins are local, exact and immutable, and expiry is checked before and after asynchronous reads', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { raw, pin, applicant } = await prepare(t)
  for (const bad of [
    { ...pin, root: 'x' },
    { ...pin, tip: null },
    { ...pin, until: Date.now() },
    { ...pin, until: 0.1 },
    { ...pin, until: Number.MAX_SAFE_INTEGER },
    { ...pin, extra: 'x' },
    null,
    '{"root":"x","root":"y"}',
    ' '.repeat(513),
  ])
    assert.throws(() => networkPin(bad))
  const value = networkPin(pin)
  assert.ok(Object.isFrozen(value))
  const little = { ...pin, until: Date.now() + 1 }
  let reads = 0
  const source = networkFile(little, async () => {
    reads++
    t.mock.timers.tick(1)
    return raw
  })
  little.until = pin.until
  assert.throws(() => {
    source.pin = value
  })
  await assert.rejects(source(), /expired/)
  await assert.rejects(source(), /expired/)
  assert.equal(reads, 1)
  const changed = networkFile(pin, async () => raw)
  assert.equal((await changed()).tip, pin.tip)
  assert.throws(
    () => createClub({ origin, policy: { root: applicant.id }, loadNetwork: changed }),
    /starting/,
  )
  raw.fill(32)
  await assert.rejects(changed())
})
test('the independent site discloses the fixed deadline and stops after removal or expiry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { file, pin, applicant } = await prepare(t)
  const env = { APP_ORIGIN: origin, LLAP_FILE: file, LLAP_PIN: JSON.stringify(pin) }
  for (const opt of [
    { ROOT: pin.root },
    { RELAY: 'http://127.0.0.1:3020' },
    { LLAP_FILE: '' },
    { LLAP_PIN: undefined },
  ])
    assert.throws(() => configuredClub({ ...env, ...opt }))
  const server = createServer(configuredClub(env)).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const url = 'http://127.0.0.1:' + server.address().port
  const send = (action, data = {}, cookie = '') =>
    fetch(url + '/api/' + action, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    })
  async function begin() {
    const response = await send('start')
    const { request, fileUntil, ...rest } = await response.json()
    assert.equal(fileUntil, pin.until)
    assert.deepEqual(Object.keys(rest).sort(), ['days', 'minimum', 'provider'])
    const proof = await answerRequest(applicant, request),
      cookie = response.headers.get('set-cookie').split(';')[0]
    return () => send('check', proof, cookie)
  }
  const check = await begin()
  assert.equal((await (await check()).json()).allowed, true)
  assert.equal((await check()).status, 401)
  assert.equal((await fetch(url + '/302-update.llap')).status, 404)
  const offline = await begin()
  await rm(file)
  assert.equal((await offline()).status, 503)
  assert.equal((await offline()).status, 401)
  const last = await begin()
  t.mock.timers.tick(60000)
  assert.equal((await last()).status, 503)
  assert.equal((await send('start')).status, 503)
})
test(
  'the command-line example checks an account against a file without a running relay',
  { timeout: 10000 },
  async (t) => {
    const { file, pin, applicant } = await prepare(t)
    const child = spawn(
      process.execPath,
      ['examples/check.js', '--file', file, JSON.stringify(pin), origin],
      { cwd: new URL('..', import.meta.url), stdio: ['pipe', 'pipe', 'pipe'] },
    )
    const done = once(child, 'exit')
    t.after(() => {
      if (child.exitCode === null) child.kill()
    })
    let output = '',
      errors = ''
    child.stderr.on('data', (data) => {
      errors += data
    })
    for await (const line of createInterface({ input: child.stdout })) {
      output += line + '\n'
      if (line.startsWith('{') && line.includes('"nonce"'))
        child.stdin.end(JSON.stringify(await answerRequest(applicant, JSON.parse(line))) + '\n')
    }
    assert.equal((await done)[0], 0, errors)
    assert.match(output, /fixed network file/)
    assert.match(output, /allowed: true/)
  },
)

test(
  'the garden starts on loopback with the selected file and displays a usable URL',
  { timeout: 10000 },
  async (t) => {
    const { file, pin } = await prepare(t)
    const child = spawn(process.execPath, ['examples/club/server.js'], {
      cwd: new URL('..', import.meta.url),
      env: {
        APP_ORIGIN: origin,
        PORT: '0',
        LLAP_FILE: file,
        LLAP_PIN: JSON.stringify(pin),
        TMPDIR: tmpdir(),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const done = once(child, 'exit')
    const logs = createInterface({ input: child.stdout })
    t.after(async () => {
      logs.close()
      if (child.exitCode === null) child.kill()
      await done
    })
    const [line] = await Promise.race([once(logs, 'line'), done.then(() => ['stopped'])])
    const address = line.split(' ').at(-1)
    assert.match(address, /^http:\/\/127\.0\.0\.1:[1-9]\d+$/)
    assert.ok(line.includes(origin))
    const response = await fetch(address + '/api/start', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).fileUntil, pin.until)
  },
)
