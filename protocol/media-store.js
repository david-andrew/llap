// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { positiveLimit } from './capacity.js'
import { id, matches, decode, encode } from './fields.js'
import { storageDays, storedCipher } from './media.js'

export class MediaLimit extends Error {}
const day = 86400000
export function readUpload(body, days) {
  if (
    !matches(body, {
      event: (e) => e?.body?.type === 'mail',
      cipher: storedCipher,
      days: (v) => v === days,
    })
  )
    throw Error('Check this file and the service’s storage period before sending.')
  return { event: body.event, bytes: decode(body.cipher) }
}

// The reference log never loses a record when a file expires. Keeping both
// tables in one database lets an interrupted send commit both rows or neither.
export function mediaStore(db, net, options = {}) {
  const { maxMediaBytes, mediaDays = 90, accessOrigin } = options
  if (maxMediaBytes === undefined) {
    if (options.mediaDays !== undefined) throw Error('MEDIA_DAYS needs MAX_MEDIA_BYTES.')
    const initialized = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='relay_media'")
      .get()
    if (initialized && db.prepare('SELECT 1 FROM relay_media LIMIT 1').get())
      throw Error('This relay database contains files. Set MAX_MEDIA_BYTES before serving it.')
    return
  }
  if (!accessOrigin) throw Error('MAX_MEDIA_BYTES requires invitation-only access.')
  positiveLimit(maxMediaBytes, 'MAX_MEDIA_BYTES')
  if (!storageDays(mediaDays)) throw Error('Set MEDIA_DAYS from 1 to 365.')
  db.exec(
    'CREATE TABLE IF NOT EXISTS relay_media(event TEXT PRIMARY KEY NOT NULL REFERENCES log(id),cipher BLOB NOT NULL,size INTEGER NOT NULL CHECK(size=length(cipher)),days INTEGER NOT NULL,expires INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS relay_media_expiry ON relay_media(expires,size)',
  )
  const totals = db.prepare(
    'SELECT count(*) AS files,coalesce(sum(size),0) AS bytes FROM relay_media WHERE expires>?',
  )
  const insert = db.prepare(
    'INSERT INTO relay_media(event,cipher,size,days,expires) VALUES(?,?,?,?,?)',
  )
  const existing = db.prepare('SELECT cipher FROM relay_media WHERE event=? AND expires>?')
  const same = db.prepare(
    'SELECT 1 FROM relay_media WHERE event=? AND expires>? AND cipher=? AND days=?',
  )
  const expire = db.prepare('DELETE FROM relay_media WHERE expires<=?')
  let stops = 0,
    cleanupFailures = 0
  expire.run(Date.now())
  const sweep = setInterval(() => {
    try {
      expire.run(Date.now())
    } catch {
      cleanupFailures++
    }
  }, 3600000)
  sweep.unref()
  function report() {
    return { bytes: totals.get(Date.now()).bytes, byteLimit: maxMediaBytes, days: mediaDays }
  }
  function stats() {
    const { bytes, files } = totals.get(Date.now())
    return {
      mediaFiles: files,
      mediaBytes: bytes,
      maxMediaBytes,
      mediaDays,
      mediaStatus:
        bytes >= maxMediaBytes ? 'full' : bytes >= 0.8 * maxMediaBytes ? 'review' : 'open',
      mediaCapacityStops: stops,
      mediaCleanupFailures: cleanupFailures,
    }
  }
  function save(event, bytes, append) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const now = Date.now()
      expire.run(now)
      if (bytes.length > maxMediaBytes - totals.get(now).bytes) {
        stops++
        throw new MediaLimit('There isn’t room for this file. Send a text or try again later.')
      }
      append()
      if (insert.run(event.id, bytes, bytes.length, mediaDays, now + mediaDays * day).changes !== 1)
        throw Error('File not stored.')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function read(owner, body) {
    if (!matches(body, { id })) return
    const event = net.events.get(body.id)
    if (
      event?.body.type !== 'mail' ||
      !event.body.members.includes(owner) ||
      net.withdrawn.has(body.id) ||
      net.archived.has(body.id) ||
      !net.canConverse(event.body.members)
    )
      return
    const row = existing.get(body.id, Date.now())
    if (row) return { cipher: encode(row.cipher) }
  }
  return {
    days: mediaDays,
    report,
    stats,
    save,
    read,
    matches: (event, bytes) => !!same.get(event.id, Date.now(), bytes, mediaDays),
    close: () => clearInterval(sweep),
  }
}
