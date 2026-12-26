// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  describePublicContent,
  maxPublicContentBytes,
  publicReference,
  readPublicContent,
} from '../protocol/content.js'
import { TransferLimit } from '../protocol/codec.js'

const abc = Uint8Array.of(97, 98, 99)
const ref = { v: 1, bytes: 3, sha256: 'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0' }

test('the reference covers the exact public bytes, independent of storage', async () => {
  const source = Buffer.from(abc)
  const pending = describePublicContent(source)
  source.fill(0)
  assert.deepEqual(await pending, ref)
  assert.ok(Object.isFrozen(publicReference(ref)))
  const stored = Buffer.from(abc)
  const bytes = await readPublicContent(ref, (key, count) => {
    assert.equal(key, ref.sha256)
    assert.equal(count, abc.length)
    return stored
  })
  stored.fill(0)
  assert.deepEqual(bytes, abc)
  assert.deepEqual(await readPublicContent(ref, () => new Blob([abc]).stream()), abc)
  assert.equal(await readPublicContent(ref, () => undefined), undefined)
})

test('malformed references and external addresses never reach a lookup', async () => {
  let calls = 0
  for (const change of [
    { v: 2 },
    { bytes: 0 },
    { bytes: 3.1 },
    { bytes: maxPublicContentBytes + 1 },
    { sha256: ref.sha256 + '=' },
    { url: 'https://example.org/' },
  ]) {
    await assert.rejects(
      readPublicContent({ ...ref, ...change }, () => ++calls),
      /reference/,
    )
  }
  assert.equal(calls, 0)
  for (const data of [new Uint8Array(0), new Uint8Array(maxPublicContentBytes + 1), 'abc'])
    await assert.rejects(describePublicContent(data), /size/)
})

test('missing bytes, substitution and oversized streams cannot satisfy a reference', async () => {
  for (const data of [abc.slice(1), new Uint8Array(4), new Blob([abc.slice(1)]).stream()])
    await assert.rejects(
      readPublicContent(ref, () => data),
      /size/,
    )
  const mutable = { ...ref }
  await assert.rejects(
    readPublicContent(mutable, async () => {
      const changed = Uint8Array.of(97, 98, 100)
      Object.assign(mutable, await describePublicContent(changed))
      return changed
    }),
    /match/,
  )
  let cancelled = false
  const stream = new ReadableStream({
    pull(c) {
      c.enqueue(abc)
    },
    cancel() {
      cancelled = true
    },
  })
  await assert.rejects(
    readPublicContent(ref, () => stream),
    TransferLimit,
  )
  assert.ok(cancelled)
})
