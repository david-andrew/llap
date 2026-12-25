// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { identity, verify, verifyBytes, decode, encode, utf } from '../protocol/events.js'
import { strictPoint, strictSignature, signingKey } from '../protocol/fields.js'
import { Network } from '../protocol/network.js'
import { grantDevice } from '../protocol/devices.js'
import { validate } from '../protocol/statement.js'

const { signatures } = JSON.parse(
  await readFile(new URL('../docs/vectors.json', import.meta.url), 'utf8'),
)
const hex = (text) => Uint8Array.from(Buffer.from(text, 'hex'))
const identityPoint = encode(hex('01' + '00'.repeat(31)))

test('every published signature case has one answer', async () => {
  assert.equal(signatures.length, 14)
  for (const { name, valid, wire } of signatures) {
    if (valid) assert.equal(typeof (await verify(wire)).id, 'string', name)
    else await assert.rejects(verify(wire), /Signature could not be verified/, name)
  }
})

test('unusual keys and signature halves are refused before a platform library sees them', () => {
  // A library that would accept any of these is never asked.
  const early = signatures.filter(
    ({ name }) => /identity|order [28]|group order|p plus 1|sign bit/.test(name) && !/cofactor/.test(name),
  )
  assert.equal(early.length, 10)
  for (const { name, wire } of early)
    assert.equal(strictPoint(decode(wire.author)) && strictSignature(decode(wire.sig)), false, name)
  for (const { valid, name, wire } of signatures.filter(({ valid }) => valid))
    assert.equal(strictPoint(decode(wire.author)) && strictSignature(decode(wire.sig)), valid, name)

  const prime = 'ed' + 'ff'.repeat(30) + '7f'
  assert.equal(strictPoint(hex(prime)), false)
  assert.equal(strictPoint(hex('ed' + 'ff'.repeat(31))), false)
  assert.equal(strictPoint(hex('ff'.repeat(32))), false)
  assert.equal(strictPoint(hex('eb' + 'ff'.repeat(30) + '7f')), true)
  assert.equal(strictPoint(hex('ed' + 'ff'.repeat(29) + 'fe7f')), true)
  assert.equal(strictPoint(new Uint8Array(31)), false)
  assert.equal(signingKey(identityPoint), false)

  const order = 'edd3f55c1a631258d69cf7a2def9de14' + '00'.repeat(15) + '10'
  const below = 'ecd3f55c1a631258d69cf7a2def9de14' + '00'.repeat(15) + '10'
  const point = '58' + '66'.repeat(31)
  assert.equal(strictSignature(hex(point + order)), false)
  assert.equal(strictSignature(hex(point + below)), true)
  assert.equal(strictSignature(hex(point + '00'.repeat(31) + '11')), false)
  assert.equal(strictSignature(hex(point + 'ff'.repeat(32))), false)
  assert.equal(strictSignature(hex('01' + '00'.repeat(31) + below)), false)
})

test('requests, statements and transfers use the same rule as records', async () => {
  const zero = encode(new Uint8Array(64).fill(0, 1).fill(1, 0, 1))
  assert.equal(await verifyBytes(identityPoint, zero, utf('anything')), false)
  await assert.rejects(validate('note', identityPoint, { text: 'anything', sig: zero }), /verify/)
})

test('a new grant cannot name a key that no signature could verify under', async () => {
  const net = new Network(),
    me = await identity(),
    box = (await identity()).box
  await net.ingest(await net.make(me, { type: 'profile', name: 'Mira', bio: '', box: me.box }))
  const wire = await net.make(me, grantDevice(identityPoint, box))
  await assert.rejects(net.ingest(wire), /cannot sign/)
  await assert.rejects(net.ingest(wire, true), /cannot sign/)
  // A copy that already stores such a grant keeps reading. The grant has no use.
  const grant = await net.replay(wire)
  assert.equal(net.devices.get(grant.id).key, identityPoint)
  assert.equal(net.heads.get(me.id), grant.id)
})
