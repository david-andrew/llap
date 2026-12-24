// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { service } from './service.js'
import { RelayView, seriesRequest } from '../protocol/relay-view.js'
import { Network } from '../protocol/network.js'
import { prepareShare, previewShare, openShare, shares } from '../protocol/sharing.js'

const post = (text) => ({ type: 'post', text, topic: '', place: '' })
async function stage(net, me, bodies) {
  const staged = net.copy()
  const events = []
  for (const body of bodies) {
    const wire = await staged.make(me, body)
    await staged.ingest(wire, true)
    events.push(wire)
  }
  return { staged, request: seriesRequest(net.tip, events) }
}
const send = (site, access, request) =>
  access.request(site.base + '/v1/events?series=1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  })

test('one request commits a large multipart publication, with the same signed history after restart', async (t) => {
  const site = await service(t)
  const { me, access } = await site.fresh()
  const view = new RelayView(site.base, access)
  const { next } = await view.refresh(new Network())
  assert.equal(view.series, true)
  const app = 'sample.photo.v1'
  const value = { data: 'x'.repeat(420000) }
  const bodies = await prepareShare(next, me, app, value, previewShare(next, me.id, 'self'))
  const { staged, request } = await stage(next, me, bodies)
  const response = await send(site, access, request)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { id: staged.heads.get(me.id) })
  assert.equal(site.r.net.tip, staged.tip)
  assert.equal(site.r.stats().submitted, 1 + bodies.length)
  assert.equal(site.r.stats().imported, 0)
  const update = await view.refresh(next)
  assert.equal(update.next.tip, staged.tip)
  assert.deepEqual((await openShare(update.next, me, shares(update.next, app)[0])).value, value)
  await site.restart()
  assert.equal(site.r.net.tip, staged.tip)
  assert.deepEqual((await openShare(site.r.net, me, shares(site.r.net, app)[0])).value, value)
})

test('a later invalid record, wrong signer, or outdated checkpoint leaves every earlier record uncommitted', async (t) => {
  const site = await service(t)
  const { me, access } = await site.fresh()
  const other = await site.fresh()
  const tip = site.r.net.tip
  const { request } = await stage(site.r.net, me, [post('one'), post('two')])
  const invalid = structuredClone(request)
  invalid.events[1].body.text = 'updated'
  assert.equal((await send(site, access, invalid)).status, 400)
  assert.equal((await send(site, other.access, request)).status, 403)
  assert.equal(site.r.net.tip, tip)
  await site.publish(other.access, other.me, post('before'))
  assert.equal((await send(site, access, request)).status, 409)
  assert.equal(site.r.net.events.size, 3)
  const changed = await stage(site.r.net, me, [post('a'), post('b')])
  assert.equal((await send(site, access, changed.request)).status, 200)
  assert.equal(site.r.net.tip, changed.staged.tip)
})

test('limits are checked for the complete series before occupying any history space', async (t) => {
  const site = await service(t, null, { maxRecords: 2 })
  const { me, access } = await site.fresh()
  const { request } = await stage(site.r.net, me, [post('one'), post('two')])
  const before = site.r.stats().historyBytes
  const response = await send(site, access, request)
  assert.equal(response.status, 503)
  assert.equal((await response.json()).code, 'history-capacity')
  assert.equal(site.r.stats().historyBytes, before)
  assert.equal(site.r.net.events.size, 1)
  assert.throws(() => seriesRequest(site.r.net.tip, Array(257).fill({})))
  assert.throws(() => seriesRequest(site.r.net.tip, [{}, 'x'.repeat(1500000)]))
  assert.equal((await site.publish(access, me, post('instead'))).status, 200)
})
