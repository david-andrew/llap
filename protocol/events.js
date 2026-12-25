// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { utf } from './codec.js'
import {
  checkEvent,
  id as validID,
  encode,
  decode,
  strictPoint,
  strictSignature,
} from './fields.js'
export { utf } from './codec.js'
export { encode, decode, reasons } from './fields.js'
export function canon(value) {
  if (Array.isArray(value)) return '[' + value.map(canon).join(',') + ']'
  if (value && typeof value === 'object') {
    const obj = value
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
export async function hash(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', utf(text)))
}
export async function codeFor(id) {
  return Array.from((await hash('llap.meet.v1/' + id)).slice(0, 10), (x) =>
    x.toString(16).padStart(2, '0'),
  )
    .join('')
    .toUpperCase()
}
async function generateKeyPair(name, usages) {
  // WebKit can intermittently reject key generation with OperationError.
  // Retry only that call, once, before any identity is returned or saved.
  try {
    return await crypto.subtle.generateKey(name, true, usages)
  } catch (error) {
    if (error?.name !== 'OperationError') throw error
    return crypto.subtle.generateKey(name, true, usages)
  }
}
export async function identity() {
  const s = await generateKeyPair('Ed25519', ['sign', 'verify'])
  const x = await generateKeyPair('X25519', ['deriveBits'])
  const pack = async (k, fmt) => encode(new Uint8Array(await crypto.subtle.exportKey(fmt, k)))
  return {
    id: await pack(s.publicKey, 'raw'),
    box: await pack(x.publicKey, 'raw'),
    signKey: await pack(s.privateKey, 'pkcs8'),
    boxKey: await pack(x.privateKey, 'pkcs8'),
  }
}
function bytes(data) {
  return utf('llap.event.v' + data.v + '\n' + canon(data))
}
export async function sign(who, prev, body, time = Date.now()) {
  const data = checkEvent({
    ...(who.device ? { v: 2, device: who.device, grant: who.grant } : { v: 1 }),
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
// Reuse only the public verification handle. Every signed statement still
// passes the full shape, encoding and signature checks, including repeats.
const publicKeys = new Map()
// The one signature check for events, transfers, requests and statements.
// Encodings a platform library might accept or refuse never reach it.
export async function verifyBytes(key, signature, message) {
  const point = decode(key),
    sig = decode(signature)
  if (!strictPoint(point) || !strictSignature(sig)) return false
  const known = publicKeys.get(key)
  let pub = known
  try {
    pub ??= await crypto.subtle.importKey('raw', point, 'Ed25519', false, ['verify'])
    if (!(await crypto.subtle.verify('Ed25519', pub, sig, message))) return false
  } catch {
    return false
  }
  if (!known && !publicKeys.has(key)) {
    if (publicKeys.size >= 128) publicKeys.delete(publicKeys.keys().next().value)
    publicKeys.set(key, pub)
  }
  return true
}
export async function verify(input) {
  const parsed = checkEvent(input, true)
  const { sig, ...data } = parsed
  if (!(await verifyBytes(data.device ?? data.author, sig, bytes(data))))
    throw Error('Signature could not be verified.')
  const id = encode(await hash(canon(parsed)))
  if (data.body.type === 'meet') Object.freeze(data.body.epoch)
  if (data.body.type === 'mail') {
    Object.freeze(data.body.members)
    for (const item of data.body.box.keys) Object.freeze(item)
    Object.freeze(data.body.box.keys)
    Object.freeze(data.body.box)
  }
  Object.freeze(data.body)
  return Object.freeze({ ...parsed, id })
}

async function conversation(me, peerBox, author, to) {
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
export async function encrypt(me, to, box, text) {
  if (!text.trim() || text.length > 2000) throw Error('Write a message of 1–2,000 characters.')
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const secret = await conversation(me, box, me.id, to)
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, secret, utf(text))
  return { type: 'dm', to, iv: encode(iv), cipher: encode(new Uint8Array(cipher)) }
}
export async function decrypt(me, peerBox, e) {
  const b = e.body
  if (b.type !== 'dm' || (e.author !== me.id && b.to !== me.id)) throw Error('Private message.')
  const secret = await conversation(me, peerBox, e.author, b.to)
  return new TextDecoder().decode(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(b.iv) }, secret, decode(b.cipher)),
  )
}

export const qrPrefix = 'llap:1:'
export function qrText(id) {
  if (!validID(id)) throw Error('Invalid profile ID.')
  return qrPrefix + id
}
export function readQr(input) {
  if (typeof input !== 'string' || !input.startsWith(qrPrefix)) return
  const id = input.slice(qrPrefix.length)
  if (validID(id)) return id
}
