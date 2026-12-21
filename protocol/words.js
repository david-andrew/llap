// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { hash, canon } from './events.js'
import { id } from './fields.js'

export const languages = Object.freeze({
  english: 'English',
  spanish: 'Español',
  french: 'Français',
  italian: 'Italiano',
  portuguese: 'Português',
  czech: 'Čeština',
  japanese: '日本語',
  korean: '한국어',
  chinese_simplified: '简体中文',
  chinese_traditional: '繁體中文',
})

// Public comparison only. No phrase is an unlock code, signature or password.
export function fingerprint(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 11) throw Error('Missing comparison data.')
  const positions = []
  let accumulator = 0,
    bits = 0
  for (const byte of bytes.subarray(0, 11)) {
    accumulator = (accumulator << 8) | byte
    bits += 8
    if (bits >= 11) {
      bits -= 11
      positions.push((accumulator >>> bits) & 2047)
      accumulator &= (1 << bits) - 1
    }
  }
  const hex = Array.from(bytes.subarray(0, 10), (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()
  return Object.freeze({ hex, positions: Object.freeze(positions) })
}
export async function profileFingerprint(key) {
  if (!id(key)) throw Error('Invalid profile key.')
  return fingerprint(await hash('llap.meet.v1/' + key))
}
export async function meetingFingerprint(a, b, epoch = []) {
  if (!id(a) || !id(b) || a === b || !Array.isArray(epoch) || epoch.length > 2 || !epoch.every(id))
    throw Error('Choose two distinct profiles and a valid link history.')
  const publicData = { keys: [a, b].sort(), epoch: [...epoch].sort() }
  return fingerprint(await hash('llap.compare.v1\n' + canon(publicData)))
}
export function wordList(text) {
  const words = text
    .trimEnd()
    .split(/\r?\n/)
    .map((w) => w.normalize('NFC'))
  if (
    words.length !== 2048 ||
    new Set(words).size !== 2048 ||
    words.some((w) => !w || /\s/.test(w))
  )
    throw Error('Invalid comparison word list.')
  return Object.freeze(words)
}
export function displayWords(print, list) {
  if (list.length !== 2048) throw Error('Choose a comparison language.')
  return print.positions.map((n) => list[n])
}
export function matchesWords(value, print, list) {
  const normalize = (s) => s.normalize('NFKD').toLowerCase().replaceAll(/\s+/g, ' ').trim()
  return normalize(value) === normalize(displayWords(print, list).join(' '))
}
