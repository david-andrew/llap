// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { nearbyCode, readNearby } from '../protocol/nearby.js'
import { Network } from '../protocol/network.js'
import { identity } from '../protocol/events.js'
import { invitation } from '../protocol/encounter.js'
import { freshNonce } from '../protocol/live.js'
import { startPairing } from '../protocol/pairing.js'

const sdp = [
  'v=0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'a=fingerprint:sha-256 AA:BB',
  'a=candidate:1 1 UDP 1 host.local 2345 typ host',
  '',
].join('\r\n')
test('nearby introductions bind the meeting ticket, response and purpose', async () => {
  const net = new Network(),
    me = await identity(),
    other = await identity()
  await net.ingest(await net.make(me, { type: 'profile', box: me.box, bio: '', name: 'Rose' }))
  const ticket = await invitation(net, me, freshNonce())
  const offer = await nearbyCode(me, { ticket }, sdp)
  assert.deepEqual((await readNearby(offer)).peer, ticket)
  const answer = await nearbyCode(me, { ticket }, sdp, offer)
  assert.ok((await readNearby(answer, { offer })).answer)
  await assert.rejects(readNearby(answer, { offer: answer }))
  await assert.rejects(readNearby(offer, { purpose: 'approve' }))
  await assert.rejects(readNearby(await nearbyCode(other, { ticket }, sdp)))
  for (const bad of [
    sdp + 'm=audio 22\r\n',
    sdp.replace('typ host', 'typ relay'),
    sdp.replace('a=candidate', 'a=other'),
  ])
    await assert.rejects(nearbyCode(me, { ticket }, bad))
  await assert.rejects(readNearby(offer + 'a'.repeat(2200)))
})
test('only the requesting device can offer, and the answer is tied to the request', async () => {
  const owner = await identity(),
    { me, code: request } = await startPairing()
  const purpose = 'approve'
  const offer = await nearbyCode(me, { request }, sdp)
  assert.equal((await readNearby(offer, { purpose })).peer.code, request)
  const answer = await nearbyCode(owner, { request }, sdp, offer)
  assert.equal((await readNearby(answer, { purpose, request, offer })).peer.key, owner.id)
  await assert.rejects(readNearby(await nearbyCode(owner, { request }, sdp), { purpose }))
  await assert.rejects(readNearby(offer))
  await assert.rejects(readNearby(answer, { purpose, request: 'other', offer }))
  await assert.rejects(readNearby(answer, { purpose, offer }))
})
