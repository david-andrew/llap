// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Relay input, files and QR packets use the same bounded, unambiguous JSON profile.
export const maxWireBytes = 500 * 1024
export const maxSeriesBytes = 1_500_000
export const maxSeriesRecords = 256
export const maxPageBytes = 1_600_000
export const maxBundleBytes = 24 * 1024 * 1024
export const maxBatch = 25_000
export const utf = (s) => new TextEncoder().encode(s)
export class TransferLimit extends Error {}

export function parseJson(raw, limit = maxWireBytes) {
  if (raw.length > limit) throw Error('Record is too large.')
  const text = typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw)
  if (typeof raw === 'string' && utf(text).length > limit) throw Error('Record is too large.')
  // JSON.parse decides syntax. Walk string boundaries first so escaped spellings
  // of the same key cannot be silently folded into a single field.
  const frames = []
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '{' || char === '[') {
      if (frames.length >= 12) throw Error('Record nesting is too deep.')
      frames.push(char === '{' ? new Set() : null)
    } else if (char === '}' || char === ']') frames.pop()
    else if (char === '"') {
      const start = i
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++
      const keys = frames.at(-1)
      if (keys) {
        let next = i + 1
        while (next < text.length && /\s/.test(text[next])) next++
        if (text[next] === ':') {
          const name = JSON.parse(text.slice(start, i + 1))
          if (keys.has(name)) throw Error('Duplicate field in signed data.')
          if (keys.size >= 64) throw Error('Too many fields in one record.')
          keys.add(name)
        }
      }
    }
  }
  return JSON.parse(text)
}

// Content-Length alone is insufficient for streamed or compressed input.
export async function readBounded(stream, limit) {
  const reader = stream.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) throw new TransferLimit('Transfer exceeded its size limit.')
      chunks.push(value)
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  const result = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

export async function readResponse(response, limit = maxPageBytes, measured) {
  if (!response.ok || !response.body)
    throw Error('Couldn’t read this relay. Check the address and try again.')
  if (Number(response.headers.get('content-length')) > limit) {
    void response.body.cancel().catch(() => {})
    throw new TransferLimit('Relay page too large.')
  }
  const bytes = await readBounded(response.body, limit)
  measured?.(bytes.length)
  return parseJson(bytes, limit)
}
