// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { binary, decode, id, instant, literal, matches } from './fields.js'
import { parseJson } from './codec.js'

// A subscription is private to a relay and an unlocked signing device.
// A chat is identified by one existing message, never by its display name.
export const maxAlertChats = 16
export const alertDays = 90
export const alertMinutes = 5
const routes = new Map([
  ['https://fcm.googleapis.com', /^\/(?:fcm\/send|wp)\/[A-Za-z0-9_:-]{16,}$/],
  ['https://updates.push.services.mozilla.com', /^\/wpush\/v[12]\/[A-Za-z0-9_-]{16,}={0,2}$/],
  ['https://web.push.apple.com', /^\/[A-Za-z0-9_-]{16,}={0,2}$/],
])
// Never treat the endpoint as a general-purpose URL. Restrict scheme, host,
// port and path, with no URL normalization, query parameters or redirects.
export function pushEndpoint(value) {
  if (typeof value !== 'string' || value.length > 2048) return false
  try {
    const { origin, pathname } = new URL(value)
    return origin + pathname === value && routes.get(origin)?.test(pathname) === true
  } catch {
    return false
  }
}
const serverKey = (value) => binary(65)(value) && decode(value)[0] === 4
export function alertCommand(value) {
  return (
    matches(value, {
      action: literal('watch'),
      key: serverKey,
      event: id,
      endpoint: pushEndpoint,
    }) ||
    matches(value, { action: literal('stop'), event: id }) ||
    matches(value, { action: literal('clear') })
  )
}

function choices(items) {
  return (
    Array.isArray(items) &&
    items.length <= maxAlertChats &&
    items.every((item) => matches(item, { event: id, until: instant })) &&
    new Set(items.map((item) => item.event)).size === items.length
  )
}
export function alertStatus(data) {
  if (
    !matches(data, { key: serverKey, device: (v) => v === null || id(v), watches: choices }) ||
    (data.device === null) !== (data.watches.length === 0)
  )
    return
  for (const item of data.watches) Object.freeze(item)
  Object.freeze(data.watches)
  return Object.freeze(data)
}
export function readAlerts(header) {
  if (typeof header !== 'string' || header.length > 2048) return
  try {
    return alertStatus(parseJson(header, 2048))
  } catch {
    // An unavailable extension must not disrupt a verified refresh.
  }
}
