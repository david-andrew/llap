import { z } from 'zod'
import { canon, decode, encode, utf, type Identity } from './events.ts'
import type { Network } from './network.ts'

const schema = z.strictObject({
  v: z.literal(1),
  origin: z
    .url()
    .max(240)
    .refine((s) => {
      try {
        const u = new URL(s)
        return u.origin === s && u.protocol === 'https:'
      } catch {
        return false
      }
    }),
  nonce: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
  until: z.int(),
})
type Request = z.infer<typeof schema>
const proof = z.strictObject({
  request: schema,
  id: z.string().length(43),
  sig: z.string().length(86),
})
const message = (request: Request, id: string) =>
  utf('llap.membership.v1\n' + canon({ request, id }))
export function readRequest(value: unknown) {
  const c = schema.safeParse(value)
  if (!c.success) throw Error('Paste the complete verification request from the other app.')
  if (c.data.until <= Date.now() || c.data.until > Date.now() + 6 * 60_000)
    throw Error('This request is out of date. Ask for a new one.')
  return c.data
}
export async function answerRequest(me: Identity, value: unknown) {
  const request = readRequest(value)
  const key = await crypto.subtle.importKey('pkcs8', decode(me.signKey), 'Ed25519', false, ['sign'])
  const sig = await crypto.subtle.sign('Ed25519', key, message(request, me.id))
  return { id: me.id, request, sig: encode(new Uint8Array(sig)) }
}

// Retain the returned verifier in the requesting session. Never reconstruct
// expected request data from a proof supplied by the claimant.
export function challenge(origin: string) {
  const request = Object.freeze(
    readRequest({
      v: 1,
      origin,
      nonce: encode(crypto.getRandomValues(new Uint8Array(32))),
      until: Date.now() + 300000,
    }),
  )
  let consumed = false
  return {
    request,
    async check(input: unknown, net: Network, root: string) {
      const { request: given, id, sig } = proof.parse(input)
      if (canon(given) !== canon(request))
        throw Error('This answer belongs to a different request.')
      const pub = await crypto.subtle.importKey('raw', decode(id), 'Ed25519', false, ['verify'])
      if (!(await crypto.subtle.verify('Ed25519', pub, decode(sig), message(request, id))))
        throw Error('Could not verify account control.')
      readRequest(request)
      if (consumed) throw Error('Already used.')
      consumed = true
      const path = net.paths(root).get(id)
      return { id, connected: !!path, hops: path ? path.length - 1 : null }
    },
  }
}
