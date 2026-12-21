// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { relay } from '../../protocol/relay.js'
import { accessStore } from '../../protocol/access-store.js'
import { invitationText } from '../../protocol/relay-access.js'
import { checkAddress, markProcess } from './check.mjs'
import {
  config,
  defaults,
  exclusive,
  privateDir,
  privateFile,
  relayOptions,
  saveNew,
  validate,
} from './config.mjs'

const MiB = 1048576
const format = (bytes) => (bytes / MiB).toFixed(1) + ' MiB'
const tips = {
  memory: 'Check available memory and other programs on the computer.',
  disk: 'Make room on the database drive. Keep the live database and companion files together.',
  slow: 'Look for other work using the computer. Wait for that work to finish.',
  storage: 'Check that the database drive is connected, writable and has free space.',
  traffic: 'Allow time for downloads. Check the internet connection if this continues.',
  history: 'Back up the service and check the history allowance on every device.',
}
const effects = {
  normal: 'Working normally.',
  busy: 'Older downloads are slowing down.',
  light: 'New uploads and invitations are paused.',
  chat: 'Small messages and connection changes have priority.',
  safety: 'Only safety changes can be saved if space permits.',
}
function printState(s, log) {
  log(
    effects[s.serviceLevel] +
      (s.serviceRecovering
        ? ' Recovering.'
        : tips[s.serviceReason]
          ? ' ' + tips[s.serviceReason]
          : ''),
  )
  if (s.historyDays !== null)
    log(
      'At this pace, ordinary history could fill in about ' +
        s.historyDays +
        ' days. Make a backup and plan ahead.',
    )
  if (['review', 'full'].includes(s.mediaStatus))
    log('Temporary files are running low on space. Check the allowance and drive space.')
  log(
    'Memory ' +
      format(s.residentBytes) +
      ' · History ' +
      format(s.historyBytes) +
      ' of ' +
      format(s.ordinaryBytes) +
      ' · Files ' +
      format(s.mediaBytes) +
      ' of ' +
      format(s.maxMediaBytes),
  )
}

// Reserve this path before SQLite opens it. Never initialize an existing
// database with a new origin or silently replace a missing log.
async function create(group, settings) {
  writeFileSync(group.file, '', { flag: 'wx', mode: 0o600 })
  let instance
  try {
    const db = new DatabaseSync(group.file)
    try {
      db.exec('CREATE TABLE llap_group(id TEXT PRIMARY KEY NOT NULL,issued INTEGER NOT NULL)')
      db.prepare('INSERT INTO llap_group VALUES(?,0)').run(settings.id)
    } finally {
      db.close()
    }
    instance = await relay(group.file, relayOptions(settings))
    saveNew(group.settings, settings)
    return instance
  } catch (e) {
    instance?.close()
    // This service has never listened or received a record.
    if (!existsSync(group.settings)) unlinkSync(group.file)
    throw e
  }
}

function claimed(db) {
  return !!db.prepare('SELECT 1 FROM admissions WHERE host=1 LIMIT 1').get()
}

// A typo on first setup must be fixable. No issued link, including one
// that has since expired, may ever be redirected to another service.
function correctAddress(group, settings, origin, local) {
  const next = validate({ ...settings, origin }, local)
  const db = new DatabaseSync(group.file)
  const temp = group.settings + '.' + randomBytes(10).toString('hex')
  let created = false
  try {
    db.exec('BEGIN IMMEDIATE')
    if (
      db.prepare('SELECT issued FROM llap_group').get()?.issued !== 0 ||
      db.prepare('SELECT 1 FROM log LIMIT 1').get() ||
      db.prepare('SELECT 1 FROM admissions LIMIT 1').get() ||
      db.prepare('SELECT 1 FROM invitations LIMIT 1').get() ||
      existsSync(group.invitation)
    )
      throw Error('This group already has an address. Use its original address to keep your group.')
    db.prepare('UPDATE relay_mode SET origin=?').run(origin)
    saveNew(temp, next)
    created = true
    renameSync(temp, group.settings)
    created = false
    db.exec('COMMIT')
    return next
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
    if (created) unlinkSync(temp)
  }
}
function cleanup(group, settings) {
  if (!existsSync(group.invitation)) return
  if (
    privateFile(group.invitation).size <= 1024 &&
    readFileSync(group.invitation, 'utf8').startsWith(settings.site + '/#llap:join:1:')
  )
    unlinkSync(group.invitation)
}

// Only the first organizer gets a local link. Restarts cannot silently grant
// another organizer. An explicit renewal replaces all unclaimed host links.
export function organizer(group, settings, renew = false) {
  const db = new DatabaseSync(group.file)
  const temp = group.invitation + '.' + randomBytes(10).toString('hex')
  let created = false
  try {
    const store = accessStore(db, null, settings.origin)
    db.exec('BEGIN IMMEDIATE')
    if (claimed(db)) {
      if (renew)
        throw Error('The organizer already joined. Use Invite a friend on their original device.')
      cleanup(group, settings)
      return 'claimed'
    }
    if (!renew && db.prepare('SELECT issued FROM llap_group').get()?.issued) return 'existing'
    if (existsSync(group.invitation)) {
      if (
        !renew ||
        privateFile(group.invitation).size > 1024 ||
        !readFileSync(group.invitation, 'utf8').startsWith(settings.site + '/#llap:join:1:')
      )
        throw Error(
          'Another file occupies the invitation path. Check it privately before starting.',
        )
    }
    db.exec('DELETE FROM invitations WHERE host=1')
    const value = settings.site + '/#' + invitationText(store.issue({ host: true }))
    writeFileSync(temp, value + '\n', { flag: 'wx', mode: 0o600, flush: true })
    created = true
    db.exec('UPDATE llap_group SET issued=1;COMMIT')
    renameSync(temp, group.invitation)
    created = false
    return 'issued'
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
    if (created) unlinkSync(temp)
  }
}

function reportLink(group, state, log) {
  if (state === 'claimed') return log('The organizer has joined. Use Invite a friend in Settings.')
  if (existsSync(group.invitation))
    log(
      'Open the private link in ' +
        group.invitation +
        ' on the organizer’s device. It lasts 24 hours from creation.',
    )
  else
    log('The first link is missing. Use renew to invalidate the old link and issue a replacement.')
  log('Keep it out of public chats. Anyone with the unused link can take the organizer role.')
}

export async function inspect(group, local, renew = false, log = console.log) {
  const settings = config(group, local)
  if (existsSync(group.review)) throw Error('Finish the recovery review before starting.')
  await checkAddress(settings)
  log('The address reaches this installation. Invitation and browser checks passed.')
  if (renew) return reportLink(group, organizer(group, settings, true), log)
  const db = new DatabaseSync(group.file, { readOnly: true })
  try {
    const { n, bytes } = db
      .prepare(
        'SELECT count(*) AS n, coalesce(sum(length(CAST(wire AS BLOB))),0) AS bytes FROM log',
      )
      .get()
    log(n + ' signed changes using ' + format(bytes) + '.')
    if (claimed(db)) reportLink(group, 'claimed', log)
    else if (db.prepare('SELECT issued FROM llap_group').get().issued)
      reportLink(group, 'existing', log)
    else log('Address ready. Keep the service running for the first invitation.')
  } finally {
    db.close()
  }
}

export async function start(group, local, origin, log = console.log) {
  if (local && origin !== undefined) throw Error('Practice mode chooses its own local address.')
  privateDir(group.dir, true)
  if (
    !existsSync(group.settings) &&
    readdirSync(group.dir).some((item) => item !== 'running.sqlite')
  )
    throw Error(
      'Use a new empty folder. This one already has files. Check for a previous service first.',
    )
  const release = exclusive(group)
  const lifetime = new AbortController()
  let settings,
    instance,
    timer,
    retry,
    checking = false,
    waiting = false,
    last,
    stopped = false
  async function stop() {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    clearTimeout(retry)
    lifetime.abort()
    try {
      await instance?.shutdown()
    } finally {
      release()
    }
  }
  function update() {
    if (stopped) return
    try {
      const stats = instance.stats()
      const state = [
        stats.serviceLevel,
        stats.serviceReason,
        stats.serviceRecovering,
        stats.historyStatus,
        stats.mediaStatus,
        stats.historyDays,
      ].join('/')
      if (last !== state) printState(stats, log)
      last = state
      if (waiting) {
        const db = new DatabaseSync(group.file, { readOnly: true })
        try {
          if (claimed(db)) {
            cleanup(group, settings)
            waiting = false
            reportLink(group, 'claimed', log)
          }
        } finally {
          db.close()
        }
      }
    } catch {
      if (last !== 'error') log('Could not read local status. Check the drive and permissions.')
      last = 'error'
    }
  }
  try {
    const existing = existsSync(group.settings)
    if (existsSync(group.review)) throw Error('Finish the recovery review before starting.')
    settings = existing ? config(group, local) : defaults(origin, local)
    const address = origin?.trim().replace(/\/$/, '')
    if (existing && address !== undefined && address !== settings.origin)
      settings = correctAddress(group, settings, address, local)
    instance = existing
      ? await relay(group.file, relayOptions(settings))
      : await create(group, settings)
    const mark = markProcess(instance.app)
    instance.app.listen(settings.port, '127.0.0.1')
    await once(instance.app, 'listening')
    log(
      'The service is running on this computer at http://127.0.0.1:' +
        settings.port +
        '. Keep this window open. Press Ctrl+C here to stop.',
    )
    if (local) log('Practice only. Run the website at ' + settings.site + ' on this same computer.')
    else log('Checking ' + settings.origin + ' for friends using ' + settings.site + '.')
    update()
    timer = setInterval(update, 10000)
    timer.unref()
    async function ready() {
      if (checking || stopped) return
      checking = true
      try {
        await checkAddress(
          settings,
          mark,
          AbortSignal.any([lifetime.signal, AbortSignal.timeout(12000)]),
        )
        if (stopped) return
        log('The address reaches this installation. Invitation and browser checks passed.')
        const state = organizer(group, settings)
        waiting = state !== 'claimed' && existsSync(group.invitation)
        reportLink(group, state, log)
      } catch (error) {
        if (stopped) return
        const message = error.message + ' No new link was created. Checking again in one minute.'
        if (message !== ready.message) log(message)
        ready.message = message
        retry = setTimeout(ready, 60000)
        retry.unref()
      } finally {
        checking = false
      }
    }
    void ready()
    return { instance, stop, update }
  } catch (error) {
    await stop()
    if (error.code === 'EADDRINUSE')
      throw Error(
        'Port ' + settings.port + ' is busy. Check whether your service is already running.',
      )
    throw error
  }
}
