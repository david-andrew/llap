// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { inputs, compare, replay } from '../examples/replay.mjs'

test('independent ports receive public signed records with no expected IDs or verdicts', () => {
  const { records, cases, format } = inputs()
  assert.equal(format, 'llap-replay/1')
  const used = new Set()
  for (const c of cases) {
    assert.ok(!('expect' in c))
    for (const k of c.replay) used.add(k)
    if (c.refuse) used.add(c.refuse)
  }
  assert.deepEqual([...used].sort(), Object.keys(records).sort())
  for (const event of Object.values(records)) {
    assert.equal(typeof event.sig, 'string')
    assert.ok(!('id' in event))
  }
})

test('shared replay cases match and the checker detects missing or changed results', async () => {
  const result = await replay()
  assert.match(compare(result), /28 signed records and 25 replay cases agree/)
  result.cases['one-sided-reports'].concerns.D = 1
  assert.throws(() => compare(result), /one-sided-reports/)
  delete result.cases['one-sided-reports']
  assert.throws(() => compare(result))
})
