// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { createHash, randomBytes } from 'node:crypto'
import { id, matches } from './fields.js'
import { accessOrigin, checkRelayAnswer, lifetime } from './relay-access.js'

const random = () => randomBytes(32).toString('base64url')
const digest = (code) => createHash('sha256').update(code).digest('base64url')
const full = () => new Error('The relay cannot create another invitation right now.')
const denied = () => new Error('Check your relay access.')
const trim = (map, limit) => {
  const now = Date.now()
  for (const [key, value] of map) if (value.until <= now) map.delete(key)
  if (map.size >= limit) throw full()
}

// Access is an operator policy local to this database. It never contributes
// a vertex or an edge to the LLAP view, and never travels in a signed update.
export function accessStore(db, net, origin) {
  const initialized = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='relay_mode'")
    .get()
  if (initialized) {
    const row = db.prepare('SELECT version,origin FROM relay_mode').all()
    if (row.length !== 1 || row[0].version !== 1 || row[0].origin !== origin)
      throw Error('This relay database requires its configured ACCESS_ORIGIN.')
  } else if (origin === undefined) return
  if (!accessOrigin(origin))
    throw Error('ACCESS_ORIGIN must be the exact HTTPS origin of this relay.')
  if (!initialized) {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(
        'CREATE TABLE relay_mode(version INTEGER NOT NULL,origin TEXT NOT NULL);' +
          'CREATE TABLE admissions(owner TEXT PRIMARY KEY NOT NULL,host INTEGER NOT NULL,active INTEGER NOT NULL,receipt TEXT UNIQUE NOT NULL);' +
          'CREATE TABLE invitations(digest TEXT PRIMARY KEY NOT NULL,until INTEGER NOT NULL,host INTEGER NOT NULL,issuer TEXT)',
      )
      db.prepare('INSERT INTO relay_mode VALUES(1,?)').run(origin)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const admitted = db.prepare('SELECT active,host,receipt FROM admissions WHERE owner=?')
  const seal = db.prepare('INSERT INTO invitations(digest,until,host,issuer) VALUES(?,?,?,?)')
  const expire = db.prepare('DELETE FROM invitations WHERE until<=?')
  const count = db.prepare('SELECT count(*) AS n FROM invitations')
  const claim = db.prepare(
    'DELETE FROM invitations WHERE digest=? AND until>? RETURNING host,issuer',
  )
  const assign = db.prepare('INSERT INTO admissions(owner,host,active,receipt) VALUES(?,?,1,?)')
  const disable = db.prepare('UPDATE admissions SET active=0 WHERE owner=? AND active=1')
  const cancel = db.prepare('DELETE FROM invitations WHERE issuer=?')
  // One organizer can volunteer to be named in status reports to members.
  // Never infer that the first profile is the computer owner.
  db.exec(
    'CREATE TABLE IF NOT EXISTS relay_contact(slot INTEGER PRIMARY KEY CHECK(slot=1), owner TEXT NOT NULL REFERENCES admissions(owner))',
  )
  const getContact = db.prepare('SELECT owner FROM relay_contact WHERE slot=1')
  const listContact = db.prepare('INSERT OR REPLACE INTO relay_contact VALUES(1,?)')
  const clearContact = db.prepare('DELETE FROM relay_contact WHERE owner=?')
  const questions = new Map()
  const sessions = new Map()
  function validKey(owner, grant) {
    if (!id(owner) || net.forks.has(owner)) return
    if (grant === null) return owner
    const entry = net.devices.get(grant)
    if (entry?.state === 'active' && entry.owner === owner) return entry.key
  }
  function organizer(owner) {
    const current = admitted.get(owner)
    return !!(current?.active && current.host && net.people.has(owner) && !net.forks.has(owner))
  }
  function issue({ host = false, issuer = null } = {}) {
    if (issuer !== null && (!organizer(issuer) || host)) throw denied()
    expire.run(Date.now())
    if (count.get().n >= 32) throw full()
    const code = random()
    const until = Date.now() + lifetime
    seal.run(digest(code), until, Number(host), issuer)
    return { origin, code, until }
  }
  function revoke(owner) {
    if (!id(owner)) throw denied()
    db.exec('BEGIN IMMEDIATE')
    try {
      const { changes } = disable.run(owner)
      cancel.run(owner)
      clearContact.run(owner)
      if (
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='push_devices'").get()
      )
        db.prepare('DELETE FROM push_devices WHERE owner=?').run(owner)
      db.exec('COMMIT')
      return changes === 1
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function challenge(body) {
    if (!matches(body, {})) throw denied()
    trim(questions, 512)
    const value = Object.freeze({ origin, nonce: random(), until: Date.now() + 120_000 })
    questions.set(value.nonce, value)
    return value
  }
  function register(owner, code, beforeAdmission) {
    // Claim and membership are one transaction. Reopening after a lost
    // response works for this key without consuming a second invitation.
    db.exec('BEGIN IMMEDIATE')
    try {
      const current = admitted.get(owner)
      if (!current) {
        const slot = claim.get(digest(code), Date.now())
        if (!slot || (slot.issuer !== null && !organizer(slot.issuer))) throw denied()
        beforeAdmission?.()
        assign.run(owner, slot.host, digest(code))
      } else if (!current.active || current.receipt !== digest(code)) throw denied()
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  async function login(body, beforeAdmission) {
    const nonce = body?.request?.nonce
    const value = questions.get(nonce)
    if (!value) throw denied()
    questions.delete(nonce)
    const { owner, grant, code } = body
    const key = validKey(owner, grant)
    if (!key) throw denied()
    await checkRelayAnswer(body, value, key)
    if (validKey(owner, grant) !== key) throw denied()
    trim(sessions, 1024)
    if (code) register(owner, code, beforeAdmission)
    const member = admitted.get(owner)
    if (!member?.active) throw denied()
    const token = random()
    const until = Date.now() + 15 * 60_000
    const canInvite = grant === null && member.host === 1
    sessions.set(digest(token), { owner, grant, until })
    return { token, until, canInvite }
  }
  function enrolled(owner, grant) {
    return !!(validKey(owner, grant) && admitted.get(owner)?.active)
  }
  function valid(session) {
    return !!(session && session.until > Date.now() && enrolled(session.owner, session.grant))
  }
  function authorize(header) {
    if (typeof header !== 'string' || !header.startsWith('Bearer ') || !id(header.slice(7))) return
    const result = sessions.get(digest(header.slice(7)))
    if (valid(result)) return result
  }
  function permits(session, wire) {
    return (
      valid(session) && wire?.author === session.owner && (wire.grant ?? null) === session.grant
    )
  }
  function invite(session, body) {
    if (!valid(session) || session.grant !== null || !matches(body, {})) throw denied()
    return issue({ issuer: session.owner })
  }
  function contact() {
    const owner = getContact.get()?.owner
    return owner && organizer(owner) ? owner : null
  }
  function help(session, body, acknowledge) {
    if (!valid(session) || session.grant !== null || !organizer(session.owner)) throw denied()
    if (matches(body, { seen: (v) => typeof v === 'string' && /^[0-9a-f]{16}$/.test(v) })) {
      if (contact() !== session.owner) throw denied()
      return acknowledge(body.seen)
    }
    if (!matches(body, { listed: (v) => typeof v === 'boolean' })) throw denied()
    if (body.listed) {
      const current = contact()
      if (current && current !== session.owner) throw denied()
      listContact.run(session.owner)
    } else clearContact.run(session.owner)
    return { contact: contact() }
  }
  return {
    challenge,
    login,
    valid,
    enrolled,
    authorize,
    permits,
    invite,
    issue,
    revoke,
    contact,
    help,
  }
}
