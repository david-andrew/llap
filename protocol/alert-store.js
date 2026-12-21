// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { createHash } from 'node:crypto'
import { alertCommand, alertDays, alertMinutes, maxAlertChats } from './alerts.js'
import { pushSender } from './web-push.js'

const maxDevices = 256
const gap = alertMinutes * 60_000
const lifetime = alertDays * 86400000
const fingerprint = (value) => createHash('sha256').update(value).digest('base64url')
const slotOf = (session) => session.grant ?? session.owner
const denied = () => Error('Check this device, service and conversation.')

// The subscription endpoint is an operator secret. It is never put in
// replicated history, a response, an invitation, a URL parameter or a log.
export function alertStore(db, net, access, options = {}) {
  if (options.pushContact === undefined) return
  if (!access) throw Error('Web Push requires an invitation-only relay.')
  const sender = pushSender(db, options.pushContact, options.pushRequest)
  db.exec(
    'CREATE TABLE IF NOT EXISTS push_devices(slot TEXT PRIMARY KEY NOT NULL,owner TEXT NOT NULL,endpoint TEXT UNIQUE NOT NULL,last INTEGER NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS push_choices(slot TEXT NOT NULL REFERENCES push_devices(slot) ON DELETE CASCADE,chat TEXT NOT NULL,event TEXT NOT NULL,until INTEGER NOT NULL,PRIMARY KEY(slot,chat));' +
      'CREATE INDEX IF NOT EXISTS push_recipient ON push_choices(chat,until);',
  )
  const current = db.prepare('SELECT owner,endpoint FROM push_devices WHERE slot=?')
  const listed = db.prepare(
    'SELECT event,until FROM push_choices WHERE slot=? AND until>? ORDER BY event',
  )
  const count = db.prepare('SELECT count(*) AS n FROM push_devices')
  const add = db.prepare('INSERT INTO push_devices(slot,owner,endpoint,last) VALUES(?,?,?,0)')
  const watch = db.prepare(
    'INSERT OR IGNORE INTO push_choices(slot,chat,event,until) VALUES(?,?,?,?)',
  )
  const drop = db.prepare('DELETE FROM push_choices WHERE slot=? AND event=?')
  const dropSlot = db.prepare('DELETE FROM push_devices WHERE slot=?')
  const empty = db.prepare(
    'DELETE FROM push_devices WHERE NOT EXISTS(SELECT 1 FROM push_choices WHERE push_choices.slot=push_devices.slot)',
  )
  const expired = db.prepare('DELETE FROM push_choices WHERE until<=?')
  const all = db.prepare(
    'SELECT slot,owner,event,chat FROM push_choices JOIN push_devices USING(slot)',
  )
  const selected = db.prepare(
    'SELECT slot FROM push_choices JOIN push_devices USING(slot) WHERE chat=? AND until>? AND owner<>?',
  )
  const target = db.prepare(
    'SELECT owner,endpoint,event FROM push_choices JOIN push_devices USING(slot) WHERE slot=? AND chat=? AND until>?',
  )
  const attempt = db.prepare('UPDATE push_devices SET last=? WHERE slot=? AND (last=0 OR last<=?)')
  const invalid = db.prepare('DELETE FROM push_devices WHERE slot=? AND endpoint=? AND last=?')
  const pending = new Map()
  const stop = new AbortController()
  let active = 0,
    accepted = 0,
    failed = 0,
    retired = 0,
    combined = 0

  function conversation(owner, event) {
    const e = net.events.get(event)
    if (
      e?.body.type !== 'mail' ||
      !e.body.members.includes(owner) ||
      net.withdrawn.has(event) ||
      net.archived.has(event) ||
      !net.canConverse(e.body.members)
    )
      return
    return e.body.members.join('.')
  }
  function eligible(slot, owner) {
    return access.enrolled(owner, slot === owner ? null : slot)
  }
  function prune() {
    expired.run(Date.now())
    for (const { slot, owner, event, chat } of all.all()) {
      if (!eligible(slot, owner) || conversation(owner, event) !== chat) drop.run(slot, event)
    }
    empty.run()
  }
  prune()
  const sweep = setInterval(() => {
    try {
      prune()
    } catch {
      failed++
    }
  }, 3600000)
  sweep.unref()

  function state(session) {
    const slot = slotOf(session)
    const watches = listed.all(slot, Date.now())
    const device = watches.length ? fingerprint(current.get(slot).endpoint) : null
    return { key: sender.key, device, watches }
  }
  function edit(session, command) {
    if (!access.valid(session) || !alertCommand(command)) throw denied()
    const slot = slotOf(session)
    const { action, event, endpoint, key } = command
    db.exec('BEGIN IMMEDIATE')
    try {
      expired.run(Date.now())
      empty.run()
      if (action === 'clear') dropSlot.run(slot)
      else if (action === 'stop') {
        drop.run(slot, event)
        empty.run()
      } else {
        const chat = conversation(session.owner, event)
        if (!chat || key !== sender.key) throw denied()
        const prior = current.get(slot)
        if (prior && (prior.owner !== session.owner || prior.endpoint !== endpoint)) throw denied()
        if (!prior) {
          if (count.get().n >= maxDevices) throw denied()
          add.run(slot, session.owner, endpoint)
        }
        watch.run(slot, chat, event, Date.now() + lifetime)
        if (listed.all(slot, Date.now()).length > maxAlertChats) throw denied()
      }
      db.exec('COMMIT')
    } catch {
      db.exec('ROLLBACK')
      throw denied()
    }
    return state(session)
  }

  async function deliver(slot, e) {
    const now = Date.now()
    const chat = e.body.members.join('.')
    const row = target.get(slot, chat, now)
    if (
      !row ||
      row.owner === e.author ||
      !eligible(slot, row.owner) ||
      !e.body.box.keys.some((k) => k.slot === slot) ||
      conversation(row.owner, row.event) !== chat ||
      conversation(row.owner, e.id) !== chat
    )
      return
    if (!attempt.run(now, slot, now - gap).changes) {
      combined++
      return
    }
    const status = await sender.send(row.endpoint, stop.signal)
    if (stop.signal.aborted) return
    if (status === 404 || status === 410) {
      retired += invalid.run(slot, row.endpoint, now).changes
    } else if (status === 201 || status === 202) accepted++
    else failed++
  }
  function drain() {
    while (!stop.signal.aborted && pending.size && active < 4) {
      const [slot, event] = pending.entries().next().value
      pending.delete(slot)
      active++
      void deliver(slot, event)
        .catch(() => {
          failed++
        })
        .finally(() => {
          active--
          drain()
        })
    }
  }
  // Only a newly committed local mail event can wake a chosen device.
  // Never block publication on a push provider or replay notifications at boot.
  function onEvent(e) {
    try {
      if (e.body.type === 'cut' || e.body.type === 'device') prune()
      if (e.body.type !== 'mail') return
      const chat = e.body.members.join('.')
      for (const { slot } of selected.all(chat, Date.now(), e.author)) {
        if (pending.has(slot)) combined++
        if (pending.size < maxDevices) pending.set(slot, e)
      }
      drain()
    } catch {
      failed++
    }
  }
  return {
    state,
    edit,
    onEvent,
    stats: () => ({
      pushDevices: count.get().n,
      pushPending: pending.size + active,
      pushAccepted: accepted,
      pushFailures: failed,
      pushRetired: retired,
      pushCombined: combined,
    }),
    close: () => {
      clearInterval(sweep)
      stop.abort()
      pending.clear()
    },
  }
}
