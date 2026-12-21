// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { canon, decode, encode, utf } from './events.js'
import { id } from './fields.js'

// A fresh content key for each object. All recipients see the same authenticated
// bytes. Key wrapping, key agreement and payload encryption use Web Crypto.
const random = (n) => crypto.getRandomValues(new Uint8Array(n))
const label = (name, context) => utf('llap.' + name + '.v1\n' + canon(context))
const keyParams = { name: 'AES-GCM', length: 256 }
async function wrappingKey(privateKey, publicKey, header, slot, usage) {
  const peer = await crypto.subtle.importKey('raw', decode(publicKey), 'X25519', false, [])
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: peer }, privateKey, 256)
  const raw = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: decode(header.salt),
      info: label('wrap', { header, slot }),
    },
    raw,
    { name: 'AES-KW', length: 256 },
    false,
    [usage],
  )
}
function metadata(context, box) {
  const { ephemeral, salt, iv } = box
  return { context, ephemeral, salt, iv }
}
function parameters(context, box) {
  return {
    name: 'AES-GCM',
    iv: decode(box.iv),
    additionalData: label('envelope', { ...metadata(context, box), keys: box.keys }),
  }
}
export async function sealEnvelope(context, recipients, bytes) {
  const slots = [...recipients].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  if (
    !slots.length ||
    slots.length > 72 ||
    slots.some(([key, box]) => !id(key) || !id(box)) ||
    new Set(slots.map(([key]) => key)).size !== slots.length
  )
    throw Error('Select active recipients.')
  const input = bytes.slice()
  const purpose = structuredClone(context)
  const pair = await crypto.subtle.generateKey('X25519', false, ['deriveBits'])
  const payload = await crypto.subtle.generateKey(keyParams, true, ['encrypt'])
  const box = {
    ephemeral: encode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
    salt: encode(random(32)),
    iv: encode(random(12)),
  }
  const header = metadata(purpose, box)
  box.keys = await Promise.all(
    slots.map(async ([slot, recipient]) => {
      const key = await wrappingKey(pair.privateKey, recipient, header, slot, 'wrapKey')
      const raw = await crypto.subtle.wrapKey('raw', payload, key, 'AES-KW')
      return { slot, wrapped: encode(new Uint8Array(raw)) }
    }),
  )
  const cipher = await crypto.subtle.encrypt(parameters(purpose, box), payload, input)
  return { ...box, cipher: encode(new Uint8Array(cipher)) }
}

export async function unseal(context, box, me, retained) {
  const key = retained
    ? await crypto.subtle.importKey('raw', decode(retained), keyParams, false, ['decrypt'])
    : await unwrap(context, box, me, false)
  return new Uint8Array(
    await crypto.subtle.decrypt(parameters(context, box), key, decode(box.cipher)),
  )
}
async function unwrap(context, box, me, exportable) {
  const slot = me.grant ?? me.id
  const packet = box.keys.find((k) => k.slot === slot)
  if (!packet) throw Error('This message predates this device. Sync with your original device.')
  const priv = await crypto.subtle.importKey('pkcs8', decode(me.boxKey), 'X25519', false, [
    'deriveBits',
  ])
  const wrap = await wrappingKey(priv, box.ephemeral, metadata(context, box), slot, 'unwrapKey')
  return crypto.subtle.unwrapKey(
    'raw',
    decode(packet.wrapped),
    wrap,
    'AES-KW',
    keyParams,
    exportable,
    ['decrypt'],
  )
}

// For an explicitly approved, encrypted transfer to another device of the
// same profile. A retained key opens this message alone.
export async function retainKey(context, box, me) {
  const key = await unwrap(context, box, me, true)
  return encode(new Uint8Array(await crypto.subtle.exportKey('raw', key)))
}
