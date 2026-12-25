// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Shared, closed record shapes. Only data fields declared here can be signed.
export const isRecord = (value) =>
  value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype

export function matches(value, required, optional = {}) {
  if (!isRecord(value)) return false
  for (const [key, validate] of Object.entries(required))
    if (!Object.hasOwn(value, key) || !validate(value[key])) return false
  for (const key of Object.keys(value))
    if (
      !Object.hasOwn(required, key) &&
      (!Object.hasOwn(optional, key) || !optional[key](value[key]))
    )
      return false
  return true
}
export const literal = (expected) => (value) => value === expected
export const string =
  (max, nonblank = false) =>
  (value) =>
    typeof value === 'string' &&
    value.length <= max &&
    value.isWellFormed() &&
    (!nonblank || value.trim().length > 0)

export function encode(bytes) {
  if (bytes instanceof Uint8Array && Uint8Array.prototype.toBase64)
    return bytes.toBase64({ alphabet: 'base64url', omitPadding: true })
  let s = ''
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
export function decode(s) {
  if (typeof s !== 'string' || !/^[\w-]*$/.test(s)) throw Error('Invalid encoding.')
  let b
  if (Uint8Array.fromBase64) b = Uint8Array.fromBase64(s, { alphabet: 'base64url' })
  else {
    const raw = atob(s.replaceAll('-', '+').replaceAll('_', '/'))
    b = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) b[i] = raw.charCodeAt(i)
  }
  if (encode(b) !== s) throw Error('Invalid key or encoding.')
  return b
}
export const binary =
  (min, max = min) =>
  (value) => {
    if (
      typeof value !== 'string' ||
      value.length < Math.ceil((min * 4) / 3) ||
      value.length > Math.ceil((max * 4) / 3)
    )
      return false
    try {
      const n = decode(value).length
      return n >= min && n <= max
    } catch {
      return false
    }
  }
export const id = binary(32)
export const signature = binary(64)

// Ed25519 libraries disagree on exactly these inputs, so they never reach one.
// A public key and the R half of a signature must be the one canonical spelling
// of a point outside the eight-element subgroup, and S must be below the order.
const order = [
  0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10,
]
const smallOrder = new Set([
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIA',
  'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIA',
  'JuiVj8KyJ7BFw_SJ8u-Y8NXfrAXTxjM5sTgCiG1T_AU',
  'JuiVj8KyJ7BFw_SJ8u-Y8NXfrAXTxjM5sTgCiG1T_IU',
  'xxdqcD1N2E-6PAt2DRBnDyogU_osOczGTsf9d5KsA3o',
  'xxdqcD1N2E-6PAt2DRBnDyogU_osOczGTsf9d5KsA_o',
  '7P________________________________________8',
  '7P_______________________________________38',
])
export function strictPoint(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) return false
  // The field prime is 2^255 - 19. A larger y repeats a smaller one.
  let high = (bytes[31] & 127) === 127 && bytes[0] >= 0xed
  for (let i = 1; high && i < 31; i++) high = bytes[i] === 255
  return !high && !smallOrder.has(encode(bytes))
}
export function strictSignature(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 64) return false
  for (let i = 31; ; i--) {
    if (i < 0 || bytes[32 + i] > order[i]) return false
    if (bytes[32 + i] < order[i]) break
  }
  return strictPoint(bytes.subarray(0, 32))
}
export const signingKey = (value) => id(value) && strictPoint(decode(value))
export function sortedKeys(list, min, max, get) {
  if (!Array.isArray(list) || list.length < min || list.length > max) return false
  for (let i = 0; i < list.length; i++) {
    const key = get(list[i])
    if (!id(key) || (i && get(list[i - 1]) >= key)) return false
  }
  return true
}
export const envelope =
  (maxBytes, maxKeys = 72) =>
  (value) =>
    matches(value, {
      ephemeral: id,
      salt: id,
      iv: binary(12),
      keys: (list) =>
        sortedKeys(list, 1, maxKeys, (item) => item?.slot) &&
        list.every((item) => matches(item, { slot: id, wrapped: binary(40) })),
      cipher: binary(17, maxBytes + 16),
    })
export const instant = (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
const text = (length) => string(length, true)
export const personName = (value) =>
  text(48)(value) && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)
export const reasons = Object.freeze(['Suspected bot', 'Spam', 'Harassment', 'Impersonation'])
function epoch(items) {
  if (!Array.isArray(items) || items.length > 2) return false
  for (const value of items) if (!id(value)) return false
  return true
}
function body(value) {
  if (!isRecord(value)) return false
  const shape = (required, optional) =>
    matches(value, { type: literal(value.type), ...required }, optional)
  switch (value.type) {
    case 'device':
      return value.action === 'grant'
        ? shape({ action: literal('grant'), key: id, box: id })
        : shape({ action: literal('revoke'), grant: id, keep: id })
    case 'profile':
      return shape({ name: personName, bio: string(240), box: id }, { kind: literal('person') })
    case 'meet':
      return shape({ to: id, epoch })
    case 'cut':
      return shape({ to: id, block: (v) => typeof v === 'boolean' })
    case 'report':
      return shape({ to: id, reason: (v) => v === null || reasons.includes(v) })
    case 'post':
      return shape(
        { text: text(4000), topic: string(40), place: string(80) },
        {
          image: (v) =>
            string(420000)(v) && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(v),
          alt: string(200),
        },
      )
    case 'reply':
      return shape({ parent: id, text: text(2000) })
    case 'vote':
      return shape({ parent: id, value: (v) => [-1, 0, 1].includes(v) && !Object.is(v, -0) })
    case 'remove':
      return shape({ parent: id })
    case 'dm':
      return shape({ to: id, iv: binary(12), cipher: binary(17, 9000) })
    case 'mail':
      return shape({
        members: (list) => sortedKeys(list, 2, 8, (key) => key),
        box: envelope(256 * 1024),
      })
    case 'app':
      return shape({
        namespace: (v) => string(80)(v) && /^[a-z][a-z0-9.-]{1,79}$/.test(v),
        data: text(4096),
      })
    default:
      return false
  }
}
export const postBody = (value) => value?.type === 'post' && body(value)
const fields = { v: literal(1), author: id, prev: (v) => v === null || id(v), time: instant, body }
const delegated = { ...fields, v: literal(2), device: id, grant: id, prev: id }
export function checkEvent(input, hasSignature) {
  // Snapshot untrusted data before the first asynchronous operation.
  const data = structuredClone(input)
  const format = data?.v === 2 ? delegated : fields
  if (!matches(data, hasSignature ? { ...format, sig: signature } : format))
    throw Error('Check the fields and length of your entry.')
  return data
}
