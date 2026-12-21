import { z } from 'zod'
// Keep browser validation compatible with a strict no-eval policy.
if (typeof window !== 'undefined') z.config({ jitless: true })

import { utf } from './codec.ts'
export { utf } from './codec.ts'
export function encode(bytes: Uint8Array) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
export function decode(s: string) {
  const b = Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
    c.charCodeAt(0),
  )
  if (encode(b) !== s) throw Error('Invalid key or encoding.')
  return b
}
export function canon(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canon).join(',') + ']'
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    return (
      '{' +
      Object.keys(obj)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canon(obj[k]))
        .join(',') +
      '}'
    )
  }
  return JSON.stringify(value)
}
export async function hash(text: string) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', utf(text)))
}
export async function codeFor(id: string) {
  return Array.from((await hash('llap.meet.v1/' + id)).slice(0, 10), (x) =>
    x.toString(16).padStart(2, '0'),
  )
    .join('')
    .toUpperCase()
}
const key = z
  .string()
  .regex(/^[\w-]{43}$/)
  .refine((v) => {
    try {
      return decode(v).length === 32
    } catch {
      return false
    }
  })
const short = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => s.trim().length > 0)
export const reasons = ['Suspected bot', 'Spam', 'Harassment', 'Impersonation'] as const
const body = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('profile'),
    name: short(48).refine((s) => !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(s)),
    kind: z.literal('person').optional(),
    bio: z.string().max(240),
    box: key,
  }),
  z.strictObject({ type: z.literal('meet'), to: key, epoch: z.array(key).max(2) }),
  z.strictObject({ type: z.literal('cut'), to: key, block: z.boolean() }),
  z.strictObject({ type: z.literal('report'), to: key, reason: z.enum(reasons).nullable() }),
  z.strictObject({
    type: z.literal('post'),
    text: short(4000),
    topic: z.string().max(40),
    place: z.string().max(80),
    image: z
      .string()
      .max(420000)
      .regex(/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/)
      .optional(),
    alt: z.string().max(200).optional(),
  }),
  z.strictObject({ type: z.literal('reply'), parent: key, text: short(2000) }),
  z.strictObject({
    type: z.literal('vote'),
    parent: key,
    value: z.union([z.literal(-1), z.literal(1), z.literal(0)]),
  }),
  z.strictObject({ type: z.literal('remove'), parent: key }),
  z.strictObject({
    type: z.literal('dm'),
    to: key,
    iv: z.string().regex(/^[\w-]{16}$/),
    cipher: z
      .string()
      .min(23)
      .max(12000)
      .regex(/^[\w-]+$/)
      .refine((s) => {
        try {
          return decode(s).length >= 17
        } catch {
          return false
        }
      }),
  }),
  z.strictObject({
    type: z.literal('app'),
    namespace: z.string().regex(/^[a-z][a-z0-9.-]{1,79}$/),
    data: short(4096),
  }),
])
const unsigned = z.strictObject({
  v: z.literal(1),
  author: key,
  prev: key.nullable(),
  time: z.int().nonnegative(),
  body,
})
const wire = unsigned.extend({ sig: z.string().regex(/^[\w-]{86}$/) })
export type Body = z.infer<typeof body>
export type Wire = z.infer<typeof wire>
export type SignedEvent = Wire & { id: string }
export type Identity = { id: string; box: string; signKey: string; boxKey: string }
export async function identity(): Promise<Identity> {
  const s = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const x = (await crypto.subtle.generateKey('X25519', true, ['deriveBits'])) as CryptoKeyPair
  const pack = async (k: CryptoKey, fmt: 'raw' | 'pkcs8') =>
    encode(new Uint8Array(await crypto.subtle.exportKey(fmt, k)))
  return {
    id: await pack(s.publicKey, 'raw'),
    box: await pack(x.publicKey, 'raw'),
    signKey: await pack(s.privateKey, 'pkcs8'),
    boxKey: await pack(x.privateKey, 'pkcs8'),
  }
}
function bytes(data: z.infer<typeof unsigned>) {
  return utf('llap.event.v1\n' + canon(data))
}
export async function sign(
  who: Identity,
  prev: string | null,
  body: Body,
  time = Date.now(),
): Promise<Wire> {
  const data = unsigned.parse({
    v: 1,
    author: who.id,
    prev,
    time,
    body: body.type === 'profile' ? { kind: 'person', ...body } : body,
  })
  const privateKey = await crypto.subtle.importKey('pkcs8', decode(who.signKey), 'Ed25519', false, [
    'sign',
  ])
  return {
    ...data,
    sig: encode(new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, bytes(data)))),
  }
}
export async function verify(input: unknown): Promise<SignedEvent> {
  const parsed = wire.safeParse(input)
  if (!parsed.success) throw Error('Check the fields and length of your entry.')
  const { sig, ...data } = parsed.data
  const pub = await crypto.subtle.importKey('raw', decode(data.author), 'Ed25519', false, [
    'verify',
  ])
  if (!(await crypto.subtle.verify('Ed25519', pub, decode(sig), bytes(data))))
    throw Error('Signature could not be verified.')
  const id = encode(await hash(canon(parsed.data)))
  if (data.body.type === 'meet') Object.freeze(data.body.epoch)
  Object.freeze(data.body)
  return Object.freeze({ ...parsed.data, id })
}

async function conversation(me: Identity, peerBox: string, author: string, to: string) {
  const secret = await crypto.subtle.importKey('pkcs8', decode(me.boxKey), 'X25519', false, [
    'deriveBits',
  ])
  const pub = await crypto.subtle.importKey('raw', decode(peerBox), 'X25519', false, [])
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: pub }, secret, 256)
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: utf('llap.dm.v1/' + author + '/' + to),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}
export async function encrypt(me: Identity, to: string, box: string, text: string): Promise<Body> {
  if (!text.trim() || text.length > 2000) throw Error('Write a message of 1–2,000 characters.')
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const secret = await conversation(me, box, me.id, to)
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, secret, utf(text))
  return { type: 'dm', to, iv: encode(iv), cipher: encode(new Uint8Array(cipher)) }
}
export async function decrypt(me: Identity, peerBox: string, e: SignedEvent) {
  const b = e.body
  if (b.type !== 'dm' || (e.author !== me.id && b.to !== me.id)) throw Error('Private message.')
  const secret = await conversation(me, peerBox, e.author, b.to)
  return new TextDecoder().decode(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(b.iv) }, secret, decode(b.cipher)),
  )
}

export const qrPrefix = 'llap:1:'
export const qrText = (id: string) => qrPrefix + key.parse(id)
export function readQr(input: string): string | undefined {
  if (!input.startsWith(qrPrefix)) return
  const id = key.safeParse(input.slice(qrPrefix.length))
  return id.success ? id.data : undefined
}
