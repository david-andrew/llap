import { maxBatch, readResponse } from './codec.ts'
import { wireOf, type Network } from './network.ts'
import type { Wire } from './events.ts'

export type Page = {
  events: Wire[]
  next: number
  more: boolean
  previous: string | null
  tip: string | null
}
export async function fetchPage(base: string, cursor: number) {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw Error('Invalid starting position.')
  const response = await fetch(base.replace(/\/$/, '') + '/v1/events?after=' + cursor, {
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  })
  const page = (await readResponse(response)) as Page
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
export async function sync(net: Network, base = '', cursor = 0, onEvent?: (w: Wire) => void) {
  const start = net.events.size
  if (cursor !== start) throw Error('Use a cursor from the same relay and graph.')
  const next = net.copy()
  const records: Wire[] = []
  for (;;) {
    const page = await fetchPage(base, cursor)
    if (page.previous !== next.tip) throw Error('The relay history changed. Keep your local copy.')
    if (records.length + page.events.length > maxBatch) throw Error('Too many events for one sync.')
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
