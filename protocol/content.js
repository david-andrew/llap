// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { encode, id, literal, matches } from './fields.js'
import { readBounded } from './codec.js'

// Public bytes only. A signed application record can name content without
// sending it to every device that verifies the author's chain.
export const maxPublicContentBytes = 512000
const size = (n) => Number.isSafeInteger(n) && n > 0 && n <= maxPublicContentBytes

export function publicReference(value) {
  if (!matches(value, { v: literal(1), bytes: size, sha256: id }))
    throw Error('Invalid public content reference.')
  return Object.freeze({ v: 1, bytes: value.bytes, sha256: value.sha256 })
}

async function digest(bytes) {
  return encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
}

export async function describePublicContent(bytes) {
  if (!(bytes instanceof Uint8Array) || !size(bytes.length))
    throw Error('Invalid public content size.')
  const copy = new Uint8Array(bytes)
  return publicReference({ v: 1, bytes: copy.length, sha256: await digest(copy) })
}

// The caller chooses where and when to look. A miss is normal. Neither
// checking a signature nor rendering an event initiates a network request.
export async function readPublicContent(reference, lookup) {
  const { sha256, bytes } = publicReference(reference)
  const source = await lookup(sha256, bytes)
  if (source === undefined) return undefined
  const data = source instanceof Uint8Array ? source : await readBounded(source, bytes)
  if (data.length !== bytes) throw Error('Incorrect public content size.')
  const copy = new Uint8Array(data)
  if ((await digest(copy)) !== sha256) throw Error('Public content does not match the record.')
  return copy
}
