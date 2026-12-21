// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { createHash } from 'node:crypto'
import {
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { relay } from '../../protocol/relay.js'
import { reviewAccess } from './review.mjs'
import {
  checkGroup,
  config,
  exclusive,
  paths,
  privateDir,
  privateFile,
  readPrivate,
  relayOptions,
  saveNew,
} from './config.mjs'

const manifest = (group) => join(group.dir, 'snapshot.json')
const invalid = () =>
  Error('This copy is incomplete or has changed. Keep the original and use a different backup.')
async function digest(file) {
  privateFile(file)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
function inspect(db, settings) {
  checkGroup(db, settings)
  if (
    db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').get()
  )
    throw invalid()
  return db.prepare('SELECT count(*) AS n FROM log').get().n
}

async function save(group, local, target, log) {
  const settings = config(group, local)
  if (existsSync(target.dir))
    throw Error('Choose a new backup folder. Existing copies will not be replaced.')
  mkdirSync(target.dir, { mode: 0o700 })
  privateDir(target.dir)
  const db = new DatabaseSync(group.file, { readOnly: true })
  try {
    // SQLite includes the committed journal and leaves the writer online.
    await backup(db, target.file)
  } finally {
    db.close()
  }
  const check = new DatabaseSync(target.file)
  let records
  try {
    check.exec('PRAGMA journal_mode=DELETE')
    records = inspect(check, settings)
  } finally {
    check.close()
  }
  saveNew(target.settings, settings)
  // Write the completion marker last. These checksums detect damage.
  // Only accept a backup obtained through a trusted, private channel.
  saveNew(manifest(target), {
    v: 1,
    records,
    created: Date.now(),
    database: await digest(target.file),
    settings: await digest(target.settings),
  })
  log(
    'Saved a private service backup with ' +
      records +
      ' signed changes. Keep this folder on a protected drive.',
  )
  log('Use verify to replay a copy before relying on it. The backup is not encrypted.')
}

async function stage(source, destination, local) {
  privateDir(source.dir)
  const info = readPrivate(manifest(source))
  if (
    info.v !== 1 ||
    !Number.isSafeInteger(info.records) ||
    info.records < 0 ||
    ['-wal', '-journal', '-shm'].some((suffix) => existsSync(source.file + suffix))
  )
    throw invalid()
  for (const name of ['settings', 'file']) {
    privateFile(source[name])
    copyFileSync(source[name], destination[name], constants.COPYFILE_EXCL)
  }
  if (
    info.settings !== (await digest(destination.settings)) ||
    info.database !== (await digest(destination.file))
  )
    throw invalid()
  const settings = config(destination, local)
  const db = new DatabaseSync(destination.file, { readOnly: true })
  try {
    if (inspect(db, settings) !== info.records) throw invalid()
  } finally {
    db.close()
  }
  // Replay only this working copy. Never modify the original backup, serve
  // it, start an outgoing connection or send a notification.
  const instance = await relay(destination.file, {
    ...relayOptions(settings),
    pushRequest: () => {
      throw Error('Offline check.')
    },
  })
  try {
    if (instance.net.events.size !== info.records) throw invalid()
    return { settings, count: info.records, tip: instance.net.tip, people: instance.net.people }
  } finally {
    instance.close()
  }
}

async function restore(group, source, local, log) {
  privateDir(group.dir, true)
  if (readdirSync(group.dir).length)
    throw Error('Restore into a new empty LLAP_HOME. Keep any current service intact.')
  const release = exclusive(group)
  const staging = paths(mkdtempSync(join(group.dir, 'restore-')))
  try {
    const { settings, count, tip, people } = await stage(source, staging, local)
    const db = new DatabaseSync(staging.file)
    let entries
    try {
      db.exec('BEGIN IMMEDIATE')
      db.exec(
        'CREATE TABLE restore_review(owner TEXT PRIMARY KEY NOT NULL); INSERT INTO restore_review SELECT owner FROM admissions WHERE active=1',
      )
      entries = db
        .prepare('SELECT owner,host FROM admissions WHERE active=1 ORDER BY owner')
        .all()
        .map(({ owner, host }) => ({
          key: owner,
          name: people.get(owner)?.name ?? 'No published name',
          organizer: !!host,
        }))
      // Backups can predate a removal, an opt-out or a revoked invitation.
      // Make the restored copy inert, even if its review file goes missing.
      db.exec('DELETE FROM invitations; DELETE FROM relay_contact; UPDATE admissions SET active=0')
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='push_devices'").get())
        db.exec('DELETE FROM push_choices; DELETE FROM push_devices')
      db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      db.close()
    }
    saveNew(group.review, {
      origin: settings.origin,
      records: count,
      tip,
      people: entries,
    })
    copyFileSync(staging.file, group.file, constants.COPYFILE_EXCL)
    saveNew(group.settings, settings)
    log(
      'Restored offline with everyone temporarily disabled. Invitations, volunteer listings and chat alert subscriptions were cleared.',
    )
    log(
      'Use resume in a private terminal. Have a current group device ready to compare its saved history and check who may return.',
    )
  } finally {
    rmSync(staging.dir, { recursive: true, force: true })
    release()
  }
}

async function resume(group, local, log, prompt) {
  const settings = config(group, local, true)
  const release = exclusive(group)
  try {
    const review = readPrivate(group.review, 1024 * 1024)
    if (review.origin !== settings.origin || !Array.isArray(review.people)) throw invalid()
    const instance = await relay(group.file, relayOptions(settings))
    try {
      if (instance.net.tip !== review.tip || instance.net.events.size !== review.records)
        throw invalid()
      for (const person of review.people)
        person.name = instance.net.people.get(person.key)?.name ?? 'No published name'
    } finally {
      instance.close()
    }
    const permitted = await reviewAccess(review, prompt)
    const db = new DatabaseSync(group.file)
    try {
      db.exec('BEGIN IMMEDIATE')
      const expected = db
        .prepare(
          'SELECT admissions.owner,host FROM restore_review JOIN admissions USING(owner) WHERE active=0 ORDER BY admissions.owner',
        )
        .all()
      if (review.people.length !== expected.length || review.records !== inspect(db, settings))
        throw invalid()
      const allow = db.prepare('UPDATE admissions SET active=1 WHERE owner=? AND active=0')
      let ownerAllowed = false
      for (const [i, { owner, host }] of expected.entries()) {
        const item = review.people[i]
        if (item?.key !== owner || item.organizer !== !!host) throw invalid()
        if (permitted.has(owner)) {
          allow.run(owner)
          if (host) ownerAllowed = true
        }
      }
      if (expected.length && !ownerAllowed)
        throw Error(
          'Confirm a current organizer before resuming. Review the keys on another device.',
        )
      db.exec('DROP TABLE restore_review;COMMIT')
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK')
      db.close()
    }
    unlinkSync(group.review)
    log(
      'Review complete. Start this copy only after stopping the old service. Check the address and test with one person first.',
    )
  } finally {
    release()
  }
}
export async function snapshot(action, group, local, folder, log = console.log, prompt) {
  if (action === 'resume') return resume(group, local, log, prompt)
  const location = paths(resolve(folder))
  if (action === 'backup') return save(group, local, location, log)
  if (action === 'restore') return restore(group, location, local, log)
  if (action !== 'verify') throw Error('Unknown backup operation.')
  const temp = paths(mkdtempSync(join(tmpdir(), 'llap-verify-')))
  try {
    const { count } = await stage(location, temp, local)
    log(
      'The backup passed structural checks and replayed ' +
        count +
        ' signed changes. Confirm it is current before recovery.',
    )
  } finally {
    rmSync(temp.dir, { recursive: true, force: true })
  }
}
