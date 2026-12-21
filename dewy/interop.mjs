// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Separate processes. The Dewy reader itself has no dependency on JS.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { Network } from '../protocol/network.js'
import { verify, canon } from '../protocol/events.js'
import { deviceFingerprint } from '../protocol/audience.js'
import { circles } from '../protocol/reach.js'
import { separatePaths } from '../protocol/review.js'
import { connectionPaths, evaluateConnection } from '../protocol/connection.js'
import {
  meetingFingerprint,
  profileFingerprint,
  displayWords,
  wordList,
} from '../protocol/words.js'

const file = (path) => readFile(new URL(path, import.meta.url), 'utf8')
const output = execFileSync(process.env.DEWY || 'dewy', ['vectors.dewy'], {
  cwd: new URL('.', import.meta.url),
  encoding: 'utf8',
  timeout: 90000,
  maxBuffer: 8 * 1024 * 1024,
})
  .trim()
  .split(/\r?\n/)
let row = 0
const check = (text) =>
  assert.equal(
    output[row++],
    text,
    'Different results on line ' + row + ' (expected ' + text + ', got ' + output[row - 1] + ')',
  )
for (let i = 0; i < 256; i++) {
  const key = 'k' + String.fromCodePoint(i)
  const text = String.fromCodePoint(i, i + 0x10000)
  const canonical = canon({ '\uE000': -1, [key]: [text, null, false], '🖖': i })
  check('json ' + Buffer.from(canonical).toString('base64url'))
}
check(
  'large ' +
    createHash('sha256')
      .update(canon('x'.repeat(400000)))
      .digest('base64url'),
)
const early = JSON.parse(await file('../docs/vectors.json'))
const example = JSON.parse(await file('../docs/replay.json'))
const wires = [
  ...early.events,
  ...Object.keys(example.records)
    .sort()
    .map((name) => example.records[name].wire),
]
for (const wire of wires) {
  const { sig, ...unsigned } = wire
  const { id } = await verify(wire)
  const payload = 'llap.event.v' + wire.v + '\n' + canon(unsigned)
  const digest = createHash('sha256').update(payload).digest('base64url')
  check(['record', id, wire.device ?? wire.author, sig, digest].join(' '))
}
for (const { name, expect } of example.cases) check('tip ' + name + ' ' + expect.tip)
for (const length of [0, 1, 2, 55, 56, 57, 63, 64, 65, 119, 120, 128, 129, 1000]) {
  const bytes = Uint8Array.from({ length }, (_, i) => (i * 173 + 29) % 256)
  check('sha ' + length + ' ' + createHash('sha256').update(bytes).digest('hex'))
}

const list = (items) => '[' + items.join(' ') + ']'
const sample = JSON.parse(await file('../docs/comparison.json'))
const [a, b] = sample.keys
check('profile ' + list((await profileFingerprint(a)).positions))
const meeting = await meetingFingerprint(a, b)
check('meet ' + list(meeting.positions))
assert.deepEqual(
  displayWords(meeting, wordList(await file('../words/english.txt'))),
  sample.english,
)
check('cut ' + list((await meetingFingerprint(a, b, [b])).positions))
check('both ' + list((await meetingFingerprint(a, b, [a, b])).positions))
const history = new Network()
for (const e of early.events) await history.replay(e)
const device = await deviceFingerprint(history, a, a)
assert.deepEqual(device.positions, sample.device.positions)
check('device ' + list(device.positions))
const cases = (await file('../docs/meetings.txt'))
  .split(/\r?\n/)
  .filter((line) => line && !line.startsWith('#'))
check('meetings ' + cases.length)

// Keep vertex order while supplying canonical 32-byte IDs for policy checks.
const id = (i) => String(i).padStart(2, '0') + 'A'.repeat(41)
const vertex = (key) => Number(key.slice(0, 2))
// Multiple solutions can have the same size. Check each witness against
// the actual permitted graph, including the cut when the bound was exact.
function integers(text) {
  assert.match(text, /^\[(?:\d+(?: \d+)*)?\]$/)
  return text === '[]' ? [] : text.slice(1, -1).split(' ').map(Number)
}
function routes(text) {
  const parsed = Array.from(text.matchAll(/\[[0-9 ]+\]/g), (match) => integers(match[0]))
  assert.equal(list(parsed.map(list)), text)
  return parsed
}
// Independently enumerate the source/sink partitions of small directed
// multigraphs. Check capacities, conservation and the claimed source side.
for (let initial = 1; initial <= 96; initial++) {
  let seed = initial
  const next = () => (seed = (seed * 16807) % 2147483647)
  const size = 2 + (next() % 7)
  const arcs = Array.from({ length: size * 4 }, () => [next() % size, next() % size, next() % 12])
  const capacity = (side) =>
    arcs.reduce((sum, [from, to, n]) => sum + (side(from) && !side(to) ? n : 0), 0)
  let optimum = Infinity
  for (let mask = 1; mask < 2 ** (size - 1); mask += 2)
    optimum = Math.min(
      optimum,
      capacity((v) => mask & (1 << v)),
    )
  const limit = initial % 39
  const total = Math.min(optimum, limit)
  const [, sentText, sideText] = output[row].split('|')
  check('flow true ' + total + ' ' + (optimum > limit) + '|' + sentText + '|' + sideText)
  const sent = integers(sentText)
  const side = integers(sideText)
  assert.equal(sent.length, arcs.length)
  const balance = Array(size).fill(0)
  for (const [i, [from, to, n]] of arcs.entries()) {
    assert.ok(sent[i] >= 0 && sent[i] <= n)
    balance[from] -= sent[i]
    balance[to] += sent[i]
  }
  balance[0] += total
  balance[size - 1] -= total
  assert.deepEqual(balance, Array(size).fill(0))
  if (optimum > limit) assert.deepEqual(side, [])
  else {
    assert.ok(side.includes(0) && !side.includes(size - 1))
    assert.equal(
      capacity((v) => side.includes(v)),
      optimum,
    )
  }
}
function witnesses(net, viewer, subject, reporters, limit) {
  const visible = net.paths(viewer)
  const validate = (paths, target) => {
    const used = new Set()
    for (const path of paths) {
      assert.ok(path.length >= 2)
      assert.equal(id(path[0]), viewer)
      const last = id(path.at(-1))
      if (target) assert.equal(last, subject)
      else assert.ok(reporters.includes(last))
      for (let i = 1; i < path.length; i++) {
        const key = id(path[i])
        assert.ok(key !== viewer && visible.has(key))
        assert.ok(net.edges.get(id(path[i - 1])).has(key))
        if (target && i === path.length - 1) continue
        assert.ok(key !== subject && !used.has(key))
        used.add(key)
      }
    }
    assert.equal(new Set(paths.map(list)).size, paths.length)
  }
  const report = separatePaths(net, viewer, reporters, { omit: subject, limit })
  const [, cutText, pathText] = output[row].split('|')
  check('reports true ' + report.more + '|' + cutText + '|' + pathText)
  const cut = integers(cutText).map(id)
  const paths = routes(pathText)
  assert.equal(paths.length, report.paths.length)
  validate(paths, false)
  assert.equal(cut.length, report.more ? 0 : paths.length)
  if (!report.more && viewer !== subject && visible.has(viewer)) {
    assert.equal(new Set(cut).size, cut.length)
    for (const key of cut) assert.ok(key !== viewer && key !== subject && visible.has(key))
    const remaining = new Set([viewer])
    for (const v of remaining)
      for (const neighbor of net.edges.get(v))
        if (visible.has(neighbor) && neighbor !== subject && !cut.includes(neighbor))
          remaining.add(neighbor)
    for (const key of reporters) if (key !== viewer) assert.ok(!remaining.has(key))
  }
  const connection = connectionPaths(net, viewer, subject, { limit })
  const [, direct] = output[row].split('|')
  check('connection true ' + (connection.hops ?? -1) + ' ' + connection.more + '|' + direct)
  const result = routes(direct)
  assert.equal(result.length, connection.paths.length)
  validate(result, true)
}
function rational(value) {
  let denominator = 1
  while (!Number.isInteger(value)) {
    value *= 2
    denominator *= 2
  }
  return denominator === 1 ? String(value) : value + '/' + denominator
}
let groups = 0,
  pairs = 0
for (let initial = 1; initial <= 16; initial++) {
  let seed = initial
  const next = () => (seed = (seed * 16807) % 2147483647)
  const n = 6 + (next() % 9)
  const net = new Network(),
    reporters = []
  for (let i = 0; i < n; i++) {
    net.people.set(id(i), { id: id(i) })
    net.edges.set(id(i), new Set())
  }
  for (let i = 0; i < n; i++) {
    if (next() % 17 === 0) net.forks.set(id(i), true)
    if (next() % 2 === 0) reporters.push(id(i))
    for (let j = i + 1; j < n; j++) {
      const roll = next() % 16
      if (roll < 4) {
        net.edges.get(id(i)).add(id(j))
        net.edges.get(id(j)).add(id(i))
        const date = ((i * 5 + j * 3 + initial) % 11) * 86400000
        net.checked.set(id(i) + '/' + id(j), date)
        net.checked.set(id(j) + '/' + id(i), date)
      }
      if (roll === 8) net.blocks.add(id(i) + '/' + id(j))
    }
  }
  for (let i = 0; i < n; i++) {
    const viewer = id(i)
    const members = [i, (i + 1) % n, (i + 2) % n].map(id)
    check('links ' + i + ' ' + net.canConverse(members))
    const c = circles(net, viewer)
    const labels = Array(n).fill(-1)
    for (const { members } of c.groups)
      for (const member of members) labels[vertex(member)] = vertex(members[0])
    const distances = Array.from({ length: n }, (_, i) => c.distances.get(i) ?? 0)
    check(
      [
        'circles',
        i,
        c.total,
        c.groups.length,
        c.edges,
        c.alternative,
        c.triangles,
        list(labels),
        list(distances),
      ].join(' '),
    )
    groups++
    for (let j = 0; j < n; j++) {
      const subject = id(j)
      net.reports = new Map(reporters.map((author) => [author, { author, to: subject }]))
      const path = net.paths(viewer).get(subject) ?? []
      const cuts = net.gateways(viewer, subject)
      const score = net.concerns(viewer, subject)
      check(
        [
          'view',
          i,
          j,
          list(path.map(vertex)),
          list(cuts.map(vertex)),
          score.sources.length,
          score.branches,
          rational(score.total),
        ].join(' '),
      )
      const minimum = 1 + ((i + j) % 3)
      witnesses(net, viewer, subject, reporters, minimum)
      const rule = evaluateConnection(
        net,
        subject,
        { root: viewer, minimum, days: 3 + (j % 5) },
        864000000,
      )
      check(
        ['check', true, rule.allowed, rule.reason, rule.hops ?? -1, rule.qualifyingHops ?? -1].join(
          ' ',
        ),
      )
      pairs++
    }
  }
}
assert.equal(row, output.length)
console.log(
  'Dewy and JavaScript agree on ' +
    wires.length +
    ' canonical records, ' +
    example.cases.length +
    ' log checkpoints, 14 digests, 5 word comparisons, ' +
    cases.length +
    ' meeting cases, 96 directed flows, ' +
    groups +
    ' group and circle checks and ' +
    pairs +
    ' network views with route witnesses, cuts and time-based policies.',
)
