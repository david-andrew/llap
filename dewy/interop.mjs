// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Separate processes. The Dewy reader itself has no dependency on JS.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { Network } from '../protocol/network.js'
import { deviceFingerprint } from '../protocol/audience.js'
import { circles } from '../protocol/reach.js'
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
for (const e of JSON.parse(await file('../docs/vectors.json')).events) await history.replay(e)
const device = await deviceFingerprint(history, a, a)
assert.deepEqual(device.positions, sample.device.positions)
check('device ' + list(device.positions))
const cases = (await file('../docs/meetings.txt'))
  .split(/\r?\n/)
  .filter((line) => line && !line.startsWith('#'))
check('meetings ' + cases.length)

const id = (i) => String(i).padStart(2, '0')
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
      for (const member of members) labels[Number(member)] = Number(members[0])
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
          list(path.map(Number)),
          list(cuts.map(Number)),
          score.sources.length,
          score.branches,
          rational(score.total),
        ].join(' '),
      )
      pairs++
    }
  }
}
assert.equal(row, output.length)
console.log(
  'Dewy and JavaScript agree on 14 digests, 5 word comparisons, ' +
    cases.length +
    ' meeting cases, ' +
    groups +
    ' group and circle checks and ' +
    pairs +
    ' network views.',
)
