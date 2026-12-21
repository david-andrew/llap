// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { codeFor } from '../protocol/events.js'
import { Network } from '../protocol/network.js'
import { activeDevices, deviceFingerprint } from '../protocol/audience.js'
import {
  languages,
  fingerprint,
  profileFingerprint,
  meetingFingerprint,
  wordList,
  displayWords,
  matchesWords,
} from '../protocol/words.js'

const read = (path) => readFile(new URL('../' + path, import.meta.url), 'utf8')
const sample = JSON.parse(await read('docs/comparison.json'))
const [a, b] = sample.keys
test('a device comparison uses the public binding in the signed example', async () => {
  const net = new Network()
  for (const e of JSON.parse(await read('docs/vectors.json')).events) await net.replay(e)
  const { positions, hex, english, ...binding } = sample.device
  assert.deepEqual(activeDevices(net, a), [{ ...binding, since: null }])
  const print = await deviceFingerprint(net, a, a)
  assert.deepEqual(print, { positions, hex })
  assert.deepEqual(displayWords(print, wordList(await read('words/english.txt'))), english)
})
const distinct = 'KaF6aFFoG81AVSRBqY4Ii1XOrWGS0KeKFE8k5hhFY8k'

test('meeting comparison is symmetric, bound to both profile IDs and cut history', async () => {
  const print = await meetingFingerprint(a, b)
  assert.deepEqual(print.positions, sample.positions)
  assert.equal(print.hex, sample.hex)
  assert.deepEqual(await meetingFingerprint(b, a), print)
  assert.notDeepEqual(await meetingFingerprint(b, distinct), print)
  assert.notDeepEqual(await meetingFingerprint(a, b, [distinct]), print)
  assert.deepEqual(await meetingFingerprint(a, b, [a, b]), await meetingFingerprint(b, a, [b, a]))
  await assert.rejects(meetingFingerprint(a, a))
  await assert.rejects(meetingFingerprint(a, ''))
  await assert.rejects(meetingFingerprint(a, b, [null]))
  await assert.rejects(meetingFingerprint(a, b, [a, b, a]))
  assert.equal((await profileFingerprint(a)).hex, await codeFor(a))
  assert.notEqual((await profileFingerprint(a)).hex, print.hex)
  await assert.rejects(profileFingerprint('abc'))
})
test('unsigned 11-bit word positions start at the most significant bit', () => {
  assert.deepEqual(fingerprint(new Uint8Array(11)).positions, Array(8).fill(0))
  assert.deepEqual(fingerprint(new Uint8Array(12).fill(255)).positions, Array(8).fill(2047))
  assert.deepEqual(
    fingerprint(Uint8Array.of(128, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1)).positions,
    [1024, 0, 0, 0, 0, 0, 0, 1],
  )
  assert.throws(() => fingerprint(new Uint8Array(10)))
  assert.throws(() => wordList('cat\n'.repeat(2048)))
  assert.throws(() => wordList('cat\ndog\n'))
})
test('all language files map the same eight positions and support normalized input', async () => {
  const print = await meetingFingerprint(a, b)
  for (const [key, language] of Object.entries(languages)) {
    const words = wordList(await read('words/' + key + '.txt'))
    const selected = displayWords(print, words)
    assert.equal(selected.length, 8, language)
    if (key === 'english') assert.deepEqual(selected, sample.english)
    assert.deepEqual(
      selected.map((w) => words.indexOf(w)),
      sample.positions,
    )
    assert.equal(
      matchesWords('  ' + selected.join('\n  ').normalize('NFD') + '\u3000', print, words),
      true,
    )
    assert.equal(matchesWords(selected.join(' ').toUpperCase(), print, words), true)
    assert.equal(matchesWords(selected.slice(0, 7).join(' '), print, words), false)
    assert.equal(matchesWords(selected.reverse().join(' '), print, words), false)
  }
})
