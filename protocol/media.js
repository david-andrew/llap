// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { binary, id, literal, matches, decode, encode } from './fields.js'
import { canon, hash, utf } from './events.js'

// A service can store the encrypted bytes for a limited time. The file key,
// type and description stay inside signed mail.
export const maxAttachmentBytes = 168 * 1024
export const storedCipher = binary(12 + 16, maxAttachmentBytes + 16)
export const storageDays = (n) => Number.isSafeInteger(n) && n >= 1 && n <= 365
export const mediaReference = (value) =>
  matches(value, {
    v: literal(1),
    service: id,
    days: storageDays,
    bytes: (n) => Number.isSafeInteger(n) && n >= 12 && n <= maxAttachmentBytes,
    iv: binary(12),
    key: id,
  })

// A mail reader can compare an already chosen service but cannot discover
// a destination to fetch from an incoming message.
const serviceId = async (origin) => encode(await hash('llap.media.service.v1\n' + origin))
const keyParams = { name: 'AES-GCM', length: 256 }
function params(file, author, members, mime) {
  const { service, days, bytes } = file
  return {
    name: 'AES-GCM',
    iv: decode(file.iv),
    tagLength: 128,
    additionalData: utf('llap.media.v1\n' + canon({ author, members, mime, service, days, bytes })),
  }
}

// One fresh key per file, used once. Mail encryption protects that key for
// exactly the same devices as the text, including explicit history grants.
export async function sealMedia(author, members, media, origin, days) {
  if (typeof origin !== 'string' || !origin || !storageDays(days))
    throw Error('Check this service’s file settings.')
  const { data, ...description } = media
  const bytes = decode(data)
  if (bytes.length < 12 || bytes.length > maxAttachmentBytes) throw Error('Check the file size.')
  const key = await crypto.subtle.generateKey(keyParams, true, ['encrypt'])
  const file = {
    v: 1,
    service: await serviceId(origin),
    days,
    bytes: bytes.length,
    iv: encode(crypto.getRandomValues(new Uint8Array(12))),
    key: encode(new Uint8Array(await crypto.subtle.exportKey('raw', key))),
  }
  const raw = await crypto.subtle.encrypt(
    params(file, author, members, description.mime),
    key,
    bytes,
  )
  return {
    message: { ...description, file },
    upload: { days, cipher: encode(new Uint8Array(raw)) },
  }
}

export async function unsealMedia(author, members, media, origin, read) {
  const { file, ...description } = media
  if (
    !mediaReference(file) ||
    typeof origin !== 'string' ||
    file.service !== (await serviceId(origin))
  )
    throw Error('This file needs the original conversation service.')
  const cipher = await read()
  if (!storedCipher(cipher) || cipher.length !== Math.ceil(((file.bytes + 16) * 4) / 3))
    throw Error('This file has an unexpected length.')
  const key = await crypto.subtle.importKey('raw', decode(file.key), keyParams, false, ['decrypt'])
  const bytes = await crypto.subtle.decrypt(
    params(file, author, members, description.mime),
    key,
    decode(cipher),
  )
  return { ...description, data: encode(new Uint8Array(bytes)) }
}
