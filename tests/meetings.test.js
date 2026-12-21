// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Network } from '../protocol/network.js'
import { linkStatus, pendingLinks } from '../protocol/links.js'

// Bare projection inputs are never sent to the wire verifier or taken as proof.
const input = await readFile(new URL('../docs/meetings.txt', import.meta.url), 'utf8')
const rank = (n) => String(n).padStart(4, '0')
const parse = (line) => {
  const [body, want] = line.split(' | ')
  const [name, ...numbers] = body.split(' ')
  const [now, ...pairs] = numbers.map(Number)
  const expected = want.split(' ').map(Number)
  assert.equal(expected.length, 7)
  assert.equal(pairs.length % 2, 0)
  const history = []
  for (let i = 0; i < pairs.length; i += 2) {
    const side = pairs[i]
    assert.ok(side === 0 || side === 1)
    history.push({
      author: String(side),
      body: { to: String(1 - side) },
      time: pairs[i + 1],
      id: rank(1 + i / 2),
    })
  }
  return { name, now, history, expected }
}
for (const line of input.trim().split(/\r?\n/)) {
  if (!line || line.startsWith('#')) continue
  const { name, now, history, expected } = parse(line)
  test('meeting projection · ' + name, () => {
    for (const order of [
      history,
      history.toReversed(),
      history.toSorted((a, b) => b.time - a.time),
    ]) {
      const net = new Network()
      for (const id of ['0', '1']) {
        net.people.set(id, { id })
        net.edges.set(id, new Set())
      }
      for (const e of order) net.confirm(e, e.body.to)
      const state = linkStatus(net, '0', '1', now),
        reverse = linkStatus(net, '1', '0', now)
      const x = state.match
      assert.deepEqual(
        [
          Number(x?.mine ?? 0),
          Number(x?.theirs ?? 0),
          x?.time ?? 0,
          Number(net.renewed.has('0/1')),
          Number(state.mine),
          Number(state.theirs),
          state.expires ?? 0,
        ],
        expected,
      )
      assert.equal(state.direct, !!expected[0])
      assert.equal(reverse.direct, state.direct)
      assert.equal(reverse.match?.theirs, x?.mine)
      assert.equal(reverse.match?.mine, x?.theirs)
      assert.equal(reverse.mine, state.theirs)
      assert.equal(reverse.theirs, state.mine)
      assert.equal(reverse.expires, state.expires)
      assert.equal(net.edges.get('0').has('1'), state.direct)
      assert.deepEqual(pendingLinks(net, '0', now), state.expires ? [state] : [])
    }
  })
}
