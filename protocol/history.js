// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { maxBatch, maxBundleBytes, maxPageBytes, readResponse, TransferLimit } from './codec.js'
import { wireOf } from './network.js'

export function fetchPage(base, cursor) {
  return readPage(base, cursor, { remaining: maxPageBytes })
}
async function readPage(base, cursor, budget, request = fetch) {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw Error('Invalid starting position.')
  const response = await request(base.replace(/\/$/, '') + '/v1/events?after=' + cursor, {
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  })
  const page = await readResponse(
    response,
    Math.min(maxPageBytes, budget.remaining),
    (n) => (budget.remaining -= n),
  )
  if (
    !page ||
    !Array.isArray(page.events) ||
    page.events.length > 100 ||
    !Number.isSafeInteger(page.next) ||
    page.next !== cursor + page.events.length ||
    typeof page.more !== 'boolean' ||
    (page.more && !page.events.length)
  )
    throw Error('Invalid relay page.')
  return page
}

// Verify all pages against an isolated view. Publish one coherent result, even
// if a late signature, dependency or history checkpoint is invalid.
export async function sync(
  net,
  base = '',
  cursor = 0,
  onEvent,
  { maxBytes = maxBundleBytes, request } = {},
) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw Error('Choose a positive byte limit for one refresh.')
  const budget = { remaining: maxBytes }
  const start = net.events.size
  if (cursor !== start) throw Error('Use a cursor from the same relay and graph.')
  const next = net.copy()
  const records = []
  for (;;) {
    if (!budget.remaining) throw new TransferLimit('This relay update exceeds the refresh limit.')
    let page
    try {
      page = await readPage(base, cursor, budget, request)
    } catch (error) {
      if (error instanceof TransferLimit && budget.remaining < maxPageBytes)
        throw new TransferLimit('This relay update exceeds the refresh limit.')
      throw error
    }
    if (page.previous !== next.tip) throw Error('The relay history changed. Keep your local copy.')
    if (records.length + page.events.length > maxBatch)
      throw new TransferLimit('Too many events for one sync.')
    for (const wire of page.events) {
      const prior = next.events.size
      const e = await next.replay(wire)
      if (next.events.size === prior) throw Error('Repeated entry in relay history.')
      records.push(wireOf(e))
    }
    if (next.tip !== page.tip) throw Error('The relay checkpoint does not match its records.')
    cursor = page.next
    if (!page.more) break
  }
  if (net.events.size !== start) throw Error('Network changed during sync. Please retry.')
  if (records.length) {
    for (const wire of records) onEvent?.(wire)
    net.replace(next)
  }
  return cursor
}
