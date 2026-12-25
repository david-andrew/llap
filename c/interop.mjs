// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { identity, canon, hash, encode, sign, verify } from '../protocol/events.js'
import { readRequest, answerRequest } from '../protocol/membership.js'
import { profileFingerprint, meetingFingerprint, fingerprint } from '../protocol/words.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const dir = await mkdtemp(join(tmpdir(), 'llap-c-'))
const binary = join(dir, 'spec')
const demo = join(dir, 'check')
const garden = 'https://garden.example'
const run = (args, input = '') =>
  spawnSync(binary, args, { encoding: 'utf8', input, timeout: 5000 })
function build(file, output) {
  const flags = [
    '-std=c11',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-Wpedantic',
    '-Wconversion',
    '-Wshadow',
    '-Wformat=2',
    '-O2',
  ]
  if (process.env.SANITIZE === '1')
    flags.push(
      '-g',
      '-fno-omit-frame-pointer',
      '-fsanitize=address,undefined',
      '-fno-sanitize-recover=all',
    )
  execFileSync(process.env.CC || 'cc', [...flags, 'c/llap.c', file, '-o', output, '-lcrypto'], {
    cwd: root,
  })
}
let comparisons = 0
function compare(args, expected) {
  const result = run(args)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), [expected.hex, ...expected.positions].join(' '))
  comparisons++
}
async function words() {
  const data = JSON.parse(await readFile(join(root, 'docs/comparison.json'), 'utf8'))
  const { keys, device } = data
  compare(['meeting', ...keys], data)
  compare(['device', device.owner, device.slot, device.key, device.box], device)
  for (let i = 0; i < 8; i++) {
    const [a, b, d, e] = await Promise.all(
      Array.from({ length: 4 }, (_, j) => hash('public LLAP test ' + i + '/' + j).then(encode)),
    )
    compare(['profile', a], await profileFingerprint(a))
    for (const epoch of [[], [e], [d, e], [e, d]]) {
      compare(['meeting', b, a, ...epoch], await meetingFingerprint(a, b, epoch))
    }
    const binding = { owner: a, slot: b, key: d, box: e }
    compare(
      ['device', a, b, d, e],
      fingerprint(await hash('llap.device.compare.v1\n' + canon(binding))),
    )
  }
  const [a, b] = keys
  for (const args of [
    ['profile', ''],
    ['profile', a + '='],
    ['profile', ' '.repeat(43)],
    ['meeting', a, a],
    ['meeting', a, b, a, b, a],
    ['meeting', a, b, 'bad'],
    ['device', a, a, b, a],
  ]) {
    assert.equal(run(args).status, 1)
  }
}

async function records() {
  const examples = JSON.parse(await readFile(join(root, 'docs/replay.json'), 'utf8'))
  const early = JSON.parse(await readFile(join(root, 'docs/vectors.json'), 'utf8'))
  const record = (wire, body = canon(wire.body)) =>
    run(
      [
        'record',
        String(wire.v),
        wire.author,
        wire.device ?? '',
        wire.grant ?? '',
        wire.prev ?? '',
        String(wire.time),
        wire.sig,
      ],
      body,
    )
  const ids = new Map()
  let count = 0,
    refused = 0
  const check = async (wire, id) => {
    assert.equal((await verify(wire)).id, id)
    const result = record(wire)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), id)
    count++
    return result.stdout.trim()
  }
  for (const [i, wire] of early.events.entries()) await check(wire, early.ids[i])
  // Both readers give the same answer for unusual keys and signature halves.
  for (const { name, valid, wire } of early.signatures) {
    if (valid) await check(wire, (await verify(wire)).id)
    else {
      await assert.rejects(verify(wire), name)
      assert.equal(record(wire).status, 1, name)
      refused++
    }
  }
  for (const [name, { wire, id }] of Object.entries(examples.records))
    ids.set(name, await check(wire, id))
  for (const { replay, expect } of examples.cases) {
    const tip = run(['log', ...Array.from(new Set(replay), (key) => ids.get(key))])
    assert.equal(tip.status, 0, tip.stderr)
    assert.equal(tip.stdout.trim(), expect.tip)
  }
  const secondary = examples.records.note.wire
  const primary = examples.records.A.wire
  const key = await identity()
  const wire = await sign(
    key,
    ids.get('A'),
    {
      type: 'post',
      text: 'Quote " and a newline\nwith a picture',
      topic: '',
      place: '',
      image: 'data:image/jpeg;base64,' + 'A'.repeat(400000),
    },
    Number.MAX_SAFE_INTEGER,
  )
  await check(wire, (await verify(wire)).id)
  for (const result of [
    record({ ...secondary, v: 1 }),
    record({ ...secondary, grant: null }),
    record({ ...secondary, prev: null }),
    record({ ...secondary, prev: ids.get('B') }),
    record({ ...secondary, device: primary.author }),
    record({ ...secondary, author: secondary.device }),
    record({ ...secondary, v: 3 }),
    record({ ...primary, time: String(2 ** 53) }),
    record({ ...primary, time: primary.time + 1 }),
    record({ ...primary, sig: primary.sig.slice(1) }),
    record({ ...primary, sig: secondary.sig }),
    record(primary, ''),
    record(primary, '{}'),
    record(primary, canon(primary.body) + '\0'),
    record(primary, '{' + ' '.repeat(512000) + '}'),
    run(['log', ids.get('B'), '']),
    run(['log', ids.get('A') + '=']),
  ]) {
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '')
  }
  return (
    count +
    ' signed records, ' +
    refused +
    ' refused signatures, ' +
    examples.cases.length +
    ' log checkpoints'
  )
}

async function checks() {
  const who = await identity(),
    other = await identity()
  const used = new Set()
  const start = Date.now()
  const issue = (origin = garden, delay = 0) => [
    'proof',
    origin,
    String(start),
    String(start + delay),
  ]
  for (const origin of [
    'http://garden.example',
    'https://',
    'https://garden.example/',
    'https://example.com:443',
    'https://example:0',
    'https://user@example.com',
    'https://example:007',
    'https://example.com:65536',
    'https://garden.example?',
    'https://example.site#top',
    'https://x..y',
    'https://UPPER.example',
    'https://127.1',
    'https://' + 'a'.repeat(64) + '.example',
    'https://a".example',
    'https://a\\b.example',
  ]) {
    assert.equal(run(issue(origin)).status, 1, origin)
  }
  async function ask({
    origin = garden,
    delay = 0,
    transform = canon,
    allowed = false,
    cli = false,
  } = {}) {
    const proc = spawn(cli ? demo : binary, cli ? [origin] : issue(origin, delay), {
      timeout: 5000,
    })
    const done = once(proc, 'close')
    let error = ''
    proc.stderr.setEncoding('utf8').on('data', (d) => {
      error += d
    })
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })
    const iter = lines[Symbol.asyncIterator]()
    try {
      const raw = (await iter.next()).value
      assert.ok(raw, error)
      const request = readRequest(JSON.parse(raw))
      assert.equal(canon(request), raw)
      assert.equal(request.origin, origin)
      if (!cli) assert.equal(request.until, start + 300000)
      assert.ok(!used.has(request.nonce))
      used.add(request.nonce)
      const response = await answerRequest(who, request)
      const data = await transform(response)
      proc.stdin.end(cli ? data + '\n' : data)
      const line = (await iter.next()).value
      if (cli) assert.equal(line, 'Signature verified for ' + who.id)
      else assert.equal(line, allowed ? who.id : 'declined', error)
      assert.equal((await done)[0], 0, error)
    } finally {
      lines.close()
      if (proc.exitCode === null) proc.kill()
    }
  }
  await ask({ cli: true, transform: JSON.stringify, allowed: true })
  const long =
    'https://' + ['a'.repeat(57), 'b'.repeat(57), 'c'.repeat(57), 'd'.repeat(58)].join('.')
  assert.equal(long.length, 240)
  for (const origin of [
    garden,
    'https://127.0.0.1:8443',
    'https://localhost',
    'https://xn--bcher-kva.example',
    long,
  ])
    await ask({ origin, delay: 299999, allowed: true })
  await ask({ delay: 300000 })
  await ask({ delay: -60001 })
  for (const transform of [
    () => '',
    () => '*'.repeat(600),
    (v) => canon(v).slice(0, -1),
    (v) => canon(v) + ' ',
    (v) => canon(v) + '\0',
    (v) => canon({ ...v, id: other.id }),
    (v) => canon({ ...v, request: { ...v.request, origin: 'https://garden.invalid' } }),
    (v) => canon({ ...v, request: { ...v.request, nonce: other.id } }),
    (v) => canon({ ...v, sig: (v.sig[0] === 'A' ? 'B' : 'A') + v.sig.slice(1) }),
    (v) => canon({ ...v, sig: v.sig.slice(0, -1) + '=' }),
    (v) => JSON.stringify({ sig: v.sig, id: v.id, request: v.request }),
    (v) => canon({ ...v, extra: true }),
    (v) => canon(v).replace('"sig":', '"sig":"","sig":'),
  ])
    await ask({ transform })
  return used.size
}
try {
  build('c/check.c', demo)
  build('c/spec.c', binary)
  await words()
  const history = await records()
  const cases = await checks()
  console.log(
    'C and JavaScript agree on ' +
      comparisons +
      ' comparisons, ' +
      history +
      ' and ' +
      cases +
      ' one-use proof cases.',
  )
} finally {
  await rm(dir, { recursive: true, force: true })
}
