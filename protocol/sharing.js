// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// A restricted item is encrypted once for a particular set of people and
// their active devices. Graph rules select people only at publication time.
// Public material stays in its original application format.
import { audienceSlots, recipientSlots } from './audience.js'
import { parseJson, utf } from './codec.js'
import { canSign } from './devices.js'
import { retainKey, sealEnvelope, unseal } from './envelope.js'
import {
  binary,
  encode,
  envelope,
  id,
  instant,
  isRecord,
  literal,
  matches,
  sortedKeys,
  string,
} from './fields.js'

export const shareNamespace = 'llap.share.v1'
export const partNamespace = 'llap.share.part.v1'
const maxBytes = 448 * 1024
const maxParts = 152
const distances = new Map([
  ['self', 0],
  ['direct', 1],
  ['two', 2],
  ['three', 3],
  ['network', Infinity],
])
const names = (list) => sortedKeys(list, 1, 72, (x) => x)
export const shareRule = (rule) => distances.has(rule) || (names(rule) && rule.length < 72)
const application = (app) => string(80)(app) && /^[a-z][a-z0-9.-]{1,79}$/.test(app)
const same = (a, b) => Array.isArray(b) && a.length === b.length && a.every((k, i) => k === b[i])
const changed = () => {
  throw Error('Who can read this has changed. Check the people and devices again.')
}

export function previewShare(net, author, rule) {
  if (!shareRule(rule)) throw Error('Choose who can see this.')
  const paths = net.paths(author)
  const members = [author]
  const manual = Array.isArray(rule)
  const limit = distances.get(rule)
  for (const other of manual ? rule : paths.keys()) {
    if (!manual && (other === author || paths.distance(other) > limit)) continue
    if (other === author || !paths.has(other) || !net.paths(other).has(author)) {
      if (manual) throw Error('Choose people you can still message.')
      continue
    }
    members.push(other)
    if (members.length > 72) break
  }
  const slots = audienceSlots(net, members.sort())
  if (slots.length > 72) throw Error('This reaches more than 72 devices. Choose fewer people.')
  return Object.freeze({
    rule: manual ? Object.freeze([...rule]) : rule,
    members: Object.freeze(members),
    slots,
  })
}

export function checkShare(net, author, expected) {
  const actual = previewShare(net, author, expected?.rule)
  if (!same(actual.members, expected.members) || !same(actual.slots, expected.slots)) changed()
  return actual
}

const base = { app: application, item: id, revision: (n) => instant(n) && n > 0 && n <= 1e12 }
const manifest = {
  ...base,
  ephemeral: id,
  salt: id,
  iv: binary(12),
  parts: (n) => instant(n) && n <= maxParts,
  tail: string(3200),
}
const context = ({ app, item, revision, author, slot }) => ({
  purpose: shareNamespace,
  app,
  item,
  revision,
  author,
  slot,
})
const record = (namespace, data) => ({ type: 'app', namespace, data })
const issuer = (e) => e.grant ?? e.author ?? e.id

// These pieces carry no wrapping header. A stopped upload can't publish a
// partial value. The final signed event binds all pieces through prev.
function pack(meta, box) {
  const { cipher, keys, salt, ephemeral, iv } = box
  const raw = cipher + '.' + JSON.stringify(keys)
  const records = []
  let start = 0
  while (raw.length - start > 3200) {
    records.push(record(partNamespace, raw.slice(start, start + 4096)))
    start += 4096
  }
  const data = JSON.stringify({
    ...meta,
    salt,
    ephemeral,
    iv,
    parts: records.length,
    tail: raw.slice(start),
  })
  if (records.length > maxParts || data.length > 4096) throw Error('This item is too large.')
  records.push(record(shareNamespace, data))
  return records
}

function unpack(net, e, v) {
  if (!matches(v, manifest)) return
  const pieces = []
  let prev = e.prev
  for (let n = 0; n < v.parts; n++) {
    const part = net.events.get(prev)
    if (
      part?.author !== e.author ||
      issuer(part) !== issuer(e) ||
      part.body.type !== 'app' ||
      part.body.namespace !== partNamespace ||
      net.archived.has(prev) ||
      net.withdrawn.has(prev) ||
      (n > 0 && part.body.data.length !== 4096)
    )
      return
    pieces.push(part.body.data)
    prev = part.prev
  }
  const raw = pieces.reverse().join('') + v.tail
  const dot = raw.indexOf('.')
  if (dot < 1) return
  const { salt, ephemeral, iv } = v
  const keys = parseJson(raw.slice(dot + 1), 12000)
  const box = { cipher: raw.slice(0, dot), keys, salt, ephemeral, iv }
  if (
    !envelope(maxBytes)(box) ||
    ![e.author, issuer(e)].every((k) => keys.some((r) => r.slot === k))
  )
    return
  keys.forEach(Object.freeze)
  Object.freeze(keys)
  return Object.freeze(box)
}

const index = new WeakMap()
const address = ({ author, app, item }) => author + '/' + app + '/' + item
function current(net) {
  const cached = index.get(net)
  if (cached?.tip === net.tip) return cached.items
  const items = new Map()
  for (const e of net.activeEvents()) {
    if (e.body.type !== 'app' || e.body.namespace !== shareNamespace) continue
    try {
      const v = parseJson(e.body.data, 16384)
      const closed = matches(v, { ...base, closed: literal(true) })
      const box = closed ? null : unpack(net, e, v)
      if (!closed && !box) continue
      const { id, author, time } = e
      const { app, item, revision } = v
      const row = Object.freeze({ id, author, slot: issuer(e), time, app, item, revision, box })
      const key = address(row)
      const prev = items.get(key)
      if (
        !prev ||
        revision > prev.revision ||
        (revision === prev.revision && (closed !== !prev.box ? closed : id > prev.id))
      )
        items.set(key, row)
    } catch {
      // Malformed or unsupported application records have no effect.
    }
  }
  index.set(net, { tip: net.tip, items })
  return items
}

export function shares(net, app) {
  return [...current(net).values()].filter((e) => e.app === app && e.box)
}

function next(net, me, app, previous) {
  if (!application(app) || !canSign(net, me)) throw Error('This device cannot share this item.')
  const item = previous ? previous.item : encode(crypto.getRandomValues(new Uint8Array(32)))
  const found = current(net).get(address({ author: me.id, app, item }))
  if (previous && (!found?.box || found.id !== previous.id || found.revision >= 1e12))
    throw Error('This item changed. Review the latest version.')
  return { app, item, revision: (found?.revision ?? 0) + 1 }
}

export async function prepareShare(net, me, app, value, expected, previous = null) {
  const meta = next(net, me, app, previous)
  const { rule, members, slots } = checkShare(net, me.id, expected)
  const bytes = utf(JSON.stringify({ rule, members, value }))
  if (bytes.length > maxBytes || !isRecord(value)) throw Error('Check the item and its size.')
  const header = context({ ...meta, author: me.id, slot: issuer(me) })
  const box = await sealEnvelope(header, recipientSlots(net, members), bytes)
  checkShare(net, me.id, { rule, members, slots })
  if (
    !canSign(net, me) ||
    (previous && current(net).get(address({ ...meta, author: me.id }))?.id !== previous.id)
  )
    changed()
  return pack(meta, box)
}

export function retireShare(net, me, previous) {
  const meta = next(net, me, previous.app, previous)
  return record(shareNamespace, JSON.stringify({ ...meta, closed: true }))
}

export function canReadShare(net, me, e) {
  if (!e?.box || !canSign(net, me)) return false
  const found = current(net).get(address(e))
  return (
    !!found &&
    found.id === e.id &&
    !!found.box &&
    found.box.keys.some((k) => k.slot === me.id) &&
    (me.id === found.author || net.canMessage(me.id, found.author))
  )
}
function lookup(net, me, e) {
  if (!canReadShare(net, me, e)) throw Error('This item is no longer available.')
  return current(net).get(address(e))
}

export async function openShare(net, me, e, retained) {
  const row = lookup(net, me, e)
  const raw = await unseal(context(row), row.box, me, retained)
  const data = parseJson(raw, maxBytes)
  if (!matches(data, { rule: shareRule, members: names, value: isRecord })) changed()
  const { rule, members } = data
  const wrapped = row.box.keys.map((k) => k.slot)
  if (
    !members.includes(row.author) ||
    !members.includes(me.id) ||
    !members.every((k) => wrapped.includes(k)) ||
    !wrapped.every((k) => members.includes(k) || members.includes(net.devices.get(k)?.owner)) ||
    (rule === 'self' && members.length !== 1) ||
    (Array.isArray(rule) &&
      !same(
        members.filter((k) => k !== row.author),
        rule,
      ))
  )
    changed()
  lookup(net, me, row)
  return data
}

// As with mail, the caller must deliver this key only through an approved
// encrypted transfer to an active device of the very same identity.
export async function shareKeyForSync(net, me, e) {
  const row = lookup(net, me, e)
  const key = await retainKey(context(row), row.box, me)
  lookup(net, me, row)
  return key
}
