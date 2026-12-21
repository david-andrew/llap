// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Optional, bounded transport for an existing text update. The digest identifies
// one collection. Only the normal reader can authenticate its contents.
import { utf } from './codec.js'
import { decode, encode, id } from './fields.js'
import { hash } from './events.js'

export const partPrefix = 'llap:qr:1:'
const size = 336
const maxCount = 128
export const maxQrBytes = size * maxCount
export const qrLifetime = 5 * 60 * 1000
const kinds = ['transfer', 'delivery', 'changes', 'private']
const kindOf = (text) => kinds.find((kind) => text.startsWith('llap:' + kind + ':1:'))

export function qrPartCount(value) {
  if (
    typeof value !== 'string' ||
    value.length > maxQrBytes ||
    !value.isWellFormed() ||
    !kindOf(value)
  )
    return 0
  const count = Math.ceil(utf(value).length / size)
  return count <= maxCount && count >= 2 ? count : 0
}

export async function splitQr(value) {
  const count = qrPartCount(value)
  if (!count) throw Error('Use a single code or a file for this update.')
  const bytes = utf(value)
  const key = partPrefix + kindOf(value) + ':' + encode(await hash(value)) + ':'
  return Array.from(
    { length: count },
    (_, i) => key + (i + 1) + ':' + count + ':' + encode(bytes.subarray(i * size, (i + 1) * size)),
  )
}

const invalid = () => {
  throw Error('Incomplete code. Point the camera at the whole square.')
}
function parsePart(text) {
  if (typeof text !== 'string' || text.length > 520 || !text.startsWith(partPrefix)) invalid()
  const fields = text.slice(partPrefix.length).split(':')
  if (fields.length !== 5) invalid()
  const [kind, digest, position, total, piece] = fields
  const index = Number(position),
    count = Number(total)
  if (
    !kinds.includes(kind) ||
    !id(digest) ||
    !Number.isInteger(index) ||
    !Number.isInteger(count) ||
    position !== String(index) ||
    total !== String(count) ||
    count < 2 ||
    count > maxCount ||
    index < 1 ||
    index > count ||
    piece.length < 2 ||
    piece.length > (size * 4) / 3 ||
    (index < count && piece.length !== (size * 4) / 3)
  )
    invalid()
  decode(piece) // Require canonical unpadded base64url before retaining the part.
  return { kind, digest, count, index, piece }
}

export class QrReader {
  #kinds
  #session
  constructor(accepted) {
    if (!Array.isArray(accepted) || !accepted.length || !accepted.every((k) => kinds.includes(k)))
      throw Error('Choose the kinds of update to scan.')
    this.#kinds = new Set(accepted)
  }
  reset() {
    this.#session = undefined
  }
  get progress() {
    const s = this.#session
    if (!s) return null
    const { count, have, until } = s
    const missing = s.parts.indexOf(null)
    return { count, have, until, next: missing === -1 ? null : missing + 1 }
  }
  async read(text, now = Date.now()) {
    const { kind, digest, count, index, piece } = parsePart(text)
    if (!this.#kinds.has(kind)) throw Error('Use the scan option for this kind of update.')
    const s = (this.#session ??= {
      kind,
      digest,
      count,
      parts: Array(count).fill(null),
      have: 0,
      until: now + qrLifetime,
    })
    if (now >= s.until) {
      this.reset()
      throw Error('This scan timed out. Start again with the latest codes.')
    }
    if (s.digest !== digest || s.count !== count || s.kind !== kind)
      throw Error('Different update. Finish this one or start the scan again.')
    const previous = s.parts[index - 1]
    if (previous !== null) {
      if (previous !== piece) throw Error('This code changed. Start the scan again.')
      return this.progress
    }
    s.parts[index - 1] = piece
    s.have++
    if (s.have !== count) return this.progress
    // All but the final piece are multiples of three bytes, so their
    // unpadded base64url spellings concatenate without any adjustment.
    try {
      const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        decode(s.parts.join('')),
      )
      if (kindOf(value) !== kind || encode(await hash(value)) !== digest)
        throw Error('These codes don’t match. Start the scan again.')
      if (s !== this.#session) throw Error('This scan was cancelled.')
      return { ...this.progress, value }
    } finally {
      if (s === this.#session) this.reset()
    }
  }
}
