// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { identity } from '../protocol/events.js'
import { Network } from '../protocol/network.js'
import { pack, transferText, readTransferText } from '../protocol/transfer.js'
import { QrReader, splitQr, qrPartCount, maxQrBytes, qrLifetime } from '../protocol/qr-parts.js'

const sample = 'llap:transfer:1:' + 'A'.repeat(321)
const digest = 'YHfPTfSwQbdwoPP0cXfp37ORPB_h80JH1UJZEDx0w9w'
const collect = async (reader, frames) => {
  let done
  for (const frame of frames) {
    assert.ok(!done)
    const { value } = await reader.read(frame)
    done = value
  }
  return done
}

test('the documented example and frame boundaries agree across UTF-8 byte lengths', async () => {
  const [first, last] = await splitQr(sample)
  assert.equal(
    first,
    'llap:qr:1:transfer:' +
      digest +
      ':1:2:' +
      Buffer.from(sample.slice(0, 336)).toString('base64url'),
  )
  assert.equal(last, 'llap:qr:1:transfer:' + digest + ':2:2:QQ')
  assert.equal(qrPartCount(sample.slice(0, 336)), 0)
  assert.equal(qrPartCount(sample), 2)
  assert.equal(qrPartCount(sample + 'X'.repeat(335)), 2)
  assert.equal(qrPartCount(sample + 'X'.repeat(336)), 3)
  const reader = new QrReader(['transfer', 'private', 'delivery', 'changes'])
  for (const kind of ['transfer', 'private', 'delivery', 'changes']) {
    const value = ('llap:' + kind + ':1:').padEnd(335, 'x') + '🍵'.repeat(200)
    const parts = await splitQr(value)
    assert.equal(parts.length, 4)
    assert.equal(await collect(reader, parts.reverse()), value)
    assert.equal(reader.progress, null)
  }
  const large = sample.padEnd(maxQrBytes, 'a')
  const frames = await splitQr(large)
  assert.equal(frames.length, 128)
  assert.ok(frames.every((s) => s.length <= 520))
  assert.equal(await collect(reader, frames.reverse()), large)
  for (const value of [
    sample.slice(0, 336),
    large + 'a',
    large.slice(0, -1) + '区',
    sample + '\ud800',
    'llap:1:' + 'x'.repeat(500),
    'llap:transfer:2:' + 'x'.repeat(500),
    'llap:device:1:' + 'x'.repeat(500),
    null,
  ]) {
    assert.equal(qrPartCount(value), 0)
    await assert.rejects(splitQr(value))
  }
})

test('repeated and out-of-order parts produce one complete signed history for the normal verifier', async () => {
  const me = await identity()
  const network = new Network()
  await network.ingest(
    await network.make(me, { type: 'profile', name: 'Clare', bio: '', box: me.box }),
  )
  for (let i = 0; i < 10; i++)
    await network.ingest(
      await network.make(me, { type: 'post', text: 'The words ' + i, topic: 'Reading', place: '' }),
    )
  const data = await pack(network, me)
  const code = await transferText(data)
  const parts = await splitQr(code)
  const reader = new QrReader(['transfer'])
  assert.ok(parts.length > 3)
  for (const part of parts.slice(1).reverse()) {
    const current = await reader.read(part)
    assert.equal(current.next, 1)
    assert.equal(current.value, undefined)
    assert.deepEqual(await reader.read(part), current)
  }
  assert.equal(reader.progress.have, parts.length - 1)
  const done = await reader.read(parts[0])
  assert.equal(done.value, code)
  assert.equal(done.next, null)
  assert.equal(reader.progress, null)
  const packet = await readTransferText(done.value)
  assert.equal(packet.net.tip, network.tip)
  assert.equal(packet.sender, me.id)
  const invalid = await transferText({ ...data, records: 1 })
  const value = await collect(reader, await splitQr(invalid))
  await assert.rejects(readTransferText(value), /Incomplete/)
})

test('a scan pins the kind, digest and total, expires and can be cancelled while finalizing', async () => {
  const [a, b] = await splitQr(sample)
  const [other] = await splitQr(sample + 'XX')
  const r = new QrReader(['transfer', 'changes'])
  assert.throws(() => new QrReader([]))
  assert.throws(() => new QrReader(['unknown']))
  await assert.rejects(new QrReader(['private']).read(a), /kind/)
  const start = await r.read(b, 1)
  assert.deepEqual(start, { have: 1, count: 2, next: 1, until: 1 + qrLifetime })
  for (const wrong of [
    other,
    a.replace('transfer:', 'changes:'),
    a.replace(':1:2:', ':1:3:'),
    b.slice(0, -2) + 'YQ',
  ]) {
    await assert.rejects(r.read(wrong, 2), /Different|changed/)
    assert.deepEqual(r.progress, start)
  }
  await assert.rejects(r.read(a, 1 + qrLifetime), /timed out/)
  assert.equal(r.progress, null)
  await r.read(a)
  const call = r.read(b)
  r.reset()
  await assert.rejects(call, /cancelled/)
  assert.equal(r.progress, null)
  assert.equal(await collect(r, [a, b]), sample)
})

test('reject malformed frames, inconsistent labels and incomplete or damaged sets', async () => {
  const [a, b] = await splitQr(sample)
  const r = new QrReader(['transfer', 'delivery'])
  for (const bad of [
    b.replace('2:2:', '0:2:'),
    b.replace('2:2:', '3:2:'),
    b.replace('2:2:', '2:129:'),
    b.replace('2:2:', '02:2:'),
    b.replace('2:2:', '2:02:'),
    b.replace('2:2:', '2:2.0:'),
    b.replace('2:2:', '1:1:'),
    b.replace(digest, 'x'),
    b.replace('transfer', 'backup'),
    a.slice(0, -4),
    a + 'a',
    b + '!',
    b.slice(0, -1) + 'R',
    b.slice(0, -2),
    b + ':ignored',
    b + '\n',
    null,
    'a'.repeat(5000),
  ]) {
    await assert.rejects(r.read(bad))
    assert.equal(r.progress, null)
  }
  await r.read(a)
  await assert.rejects(r.read(b.slice(0, -2) + 'YQ'), /don’t match/)
  assert.equal(r.progress, null)
  await assert.rejects(
    collect(
      r,
      [a, b].map((x) => x.replace('transfer:', 'delivery:')),
    ),
    /don’t match/,
  )
  assert.equal(r.progress, null)
  assert.equal(await collect(r, [b, a]), sample)
})
