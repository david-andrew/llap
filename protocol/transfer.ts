import { z } from 'zod'
import { maxBundleBytes, maxBatch, parseJson, readBounded, utf } from './codec.ts'
import { canon, decode, encode, type Identity, type Wire } from './events.ts'
import { Network, wireOf } from './network.ts'

const key = z.string().regex(/^[\w-]{43}$/)
const header = z.strictObject({
  format: z.literal('llap/1'),
  sender: key,
  tip: key,
  records: z.int().positive().max(maxBatch),
})
const shape = header.extend({
  signature: z.string().length(86),
  events: z.array(z.unknown()).max(maxBatch),
})
type Header = z.infer<typeof header>
export type Bundle = Header & { events: Wire[]; signature: string }
const message = (h: Header) => utf('llap.transfer.v1\n' + canon(h))

// This is a transport receipt. It grants no link, login or device authority.
export async function pack(net: Network, me: Identity): Promise<Bundle> {
  if (!net.people.has(me.id) || !net.tip) throw Error('Create your own profile before sharing.')
  const h = header.parse({
    format: 'llap/1',
    sender: me.id,
    tip: net.tip,
    records: net.events.size,
  })
  const events = Array.from(net.events.values(), wireOf)
  const key = await crypto.subtle.importKey('pkcs8', decode(me.signKey), 'Ed25519', false, ['sign'])
  const signature = encode(new Uint8Array(await crypto.subtle.sign('Ed25519', key, message(h))))
  const data = { ...h, events, signature }
  if (utf(JSON.stringify(data)).length > maxBundleBytes)
    throw Error('This network is too large for a single transfer.')
  return data
}

export async function unpack(raw: string | Uint8Array) {
  const parsed = shape.safeParse(parseJson(raw, maxBundleBytes))
  if (!parsed.success) throw Error('Choose a signed LLAP transfer file.')
  const { events, signature, ...h } = parsed.data
  if (events.length !== h.records) throw Error('Incomplete network transfer.')
  const key = await crypto.subtle.importKey('raw', decode(h.sender), 'Ed25519', false, ['verify'])
  if (!(await crypto.subtle.verify('Ed25519', key, decode(signature), message(h))))
    throw Error('Could not verify the sender of this transfer.')
  const net = new Network()
  for (const w of events) await net.replay(w)
  if (!net.people.has(h.sender) || net.events.size !== events.length || net.tip !== h.tip)
    throw Error('These records do not match the signed transfer.')
  return { net, sender: h.sender }
}

// Build a preview so a caller can commit to durable local storage before
// replacing the active view. Input undergoes fresh signature verification.
export async function merge(local: Network, other: Network) {
  const next = local.copy()
  const records: Wire[] = []
  for (const e of other.events.values()) {
    if (next.events.has(e.id)) continue
    const wire = wireOf(e)
    await next.replay(wire)
    records.push(wire)
  }
  return { next, records }
}
export const transferPrefix = 'llap:transfer:1:'
export async function transferText(bundle: Bundle) {
  const input = utf(JSON.stringify(bundle))
  const stream = new Blob([input]).stream().pipeThrough(new CompressionStream('gzip'))
  return transferPrefix + encode(await readBounded(stream, maxBundleBytes))
}
export async function readTransferText(value: string) {
  if (!value.startsWith(transferPrefix) || value.length > maxBundleBytes * 1.4)
    throw Error('Not a network transfer.')
  const stream = new Blob([decode(value.slice(transferPrefix.length))])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'))
  return unpack(await readBounded(stream, maxBundleBytes))
}
