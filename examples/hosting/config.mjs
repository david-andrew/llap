// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { accessOrigin } from '../../protocol/relay-access.js'
import { relaySettings, positiveLimit } from '../../protocol/capacity.js'
import { parseJson } from '../../protocol/codec.js'
import { matches } from '../../protocol/fields.js'

const source = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
export const paths = (dir) => ({
  dir,
  settings: join(dir, 'settings.json'),
  file: join(dir, 'history.sqlite'),
  invitation: join(dir, 'start.txt'),
  review: join(dir, 'review.json'),
})
export function home(local = false, env = process.env) {
  const data = env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  const root = env.LLAP_HOME || join(data, 'llap', local ? 'practice' : 'group')
  if (!isAbsolute(root)) throw Error('Use an absolute path for the private service folder.')
  return paths(resolve(root))
}

export function privateDir(dir, create = false) {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!existsSync(dir))
    throw Error('No service folder here. Check the location or start a new service.')
  const real = realpathSync(dir)
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid())
    throw Error(
      'Choose a private folder you own. On Linux give only yourself access with mode 700.',
    )
  if (real === source || real.startsWith(source + sep))
    throw Error('Choose a private location outside the downloaded source folder.')
}

export function privateFile(path) {
  if (!existsSync(path))
    throw Error('A required service file is missing. Check the folder and your backups.')
  const info = lstatSync(path)
  if (!info.isFile() || info.nlink !== 1 || info.mode & 0o077 || info.uid !== process.getuid())
    throw Error(
      'Keep service files private and owned by the person running the service. Use mode 600 on Linux.',
    )
  return info
}
export function readPrivate(path, limit = 4096) {
  if (privateFile(path).size > limit) throw Error('Unexpected settings file. Check your backup.')
  return parseJson(readFileSync(path), limit)
}
export function saveNew(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  })
}

const integer = (v) => Number.isSafeInteger(v) && v > 0
const localAddress = (port) => 'http://127.0.0.1:' + port
export function validate(settings, local) {
  if (
    !matches(
      settings,
      {
        v: (v) => v === 1,
        id: (v) => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v),
        origin: accessOrigin,
        site: accessOrigin,
        port: (v) => integer(v) && v >= 1024 && v <= 65535,
        maxMediaBytes: integer,
        mediaDays: (v) => integer(v) && v <= 365,
        maxRecords: (v) => integer(v) && v <= 25000,
        maxHistoryBytes: (v) => integer(v) && v <= 20 * 1024 * 1024,
      },
      { memoryMiB: integer, pushContact: (v) => typeof v === 'string' && v.length <= 240 },
    )
  )
    throw Error(
      'Check the service settings. Use a complete address without a path, like https://group.example.org.',
    )
  if (local) {
    if (
      settings.origin !== localAddress(settings.port) ||
      !settings.site.startsWith('http://127.0.0.1:')
    )
      throw Error(
        'Practice mode uses two loopback addresses. Check the folder or leave out --local.',
      )
  } else if (!settings.origin.startsWith('https://') || !settings.site.startsWith('https://'))
    throw Error(
      'Choose a secure HTTPS service and website. Use --local only for practice on this computer.',
    )
  if (settings.site === settings.origin)
    throw Error('Choose separate addresses for the service and the website.')
  return settings
}
export function defaults(origin, local, env = process.env) {
  const port = positiveLimit(Number(env.PORT ?? 3021), 'PORT')
  if (local && origin) throw Error('Practice mode chooses its own local address.')
  return validate(
    {
      v: 1,
      id: randomBytes(16).toString('hex'),
      origin: local ? localAddress(port) : origin?.trim().replace(/\/$/, ''),
      site: env.APP_ORIGIN ?? (local ? localAddress(3020) : 'https://302.social'),
      port,
      maxRecords: 25000,
      maxHistoryBytes: 20 * 1024 * 1024,
      maxMediaBytes: 64 * 1024 * 1024,
      mediaDays: 90,
      ...relaySettings(env),
    },
    local,
  )
}
export function config(group, local, review = false) {
  privateDir(group.dir)
  const data = validate(readPrivate(group.settings), local)
  privateFile(group.file)
  const db = new DatabaseSync(group.file, { readOnly: true })
  try {
    checkGroup(db, data)
    if (
      !review &&
      (existsSync(group.review) ||
        db.prepare("SELECT 1 FROM sqlite_schema WHERE name='restore_review'").get())
    )
      throw Error('Finish the recovery review before starting.')
  } finally {
    db.close()
  }
  return data
}
export function checkGroup(db, settings) {
  const info = db.prepare('SELECT id FROM llap_group').all()
  const mode = db.prepare('SELECT origin,version FROM relay_mode').all()
  if (
    info.length !== 1 ||
    info[0].id !== settings.id ||
    mode.length !== 1 ||
    mode[0].origin !== settings.origin ||
    mode[0].version !== 1
  )
    throw Error('The database and service settings do not match. Check the origin and backup.')
}
export function relayOptions({
  origin,
  maxRecords,
  maxHistoryBytes,
  maxMediaBytes,
  mediaDays,
  memoryMiB,
  pushContact,
}) {
  return {
    accessOrigin: origin,
    maxRecords,
    maxHistoryBytes,
    maxMediaBytes,
    mediaDays,
    memoryMiB,
    pushContact,
  }
}

// The kernel drops a SQLite file lock if the process dies, including after
// a power loss. The live history stays independently accessible to backups.
export function exclusive(group) {
  const file = join(group.dir, 'running.sqlite')
  if (existsSync(file)) privateFile(file)
  const guard = new DatabaseSync(file)
  try {
    guard.exec('BEGIN EXCLUSIVE')
    return () => guard.close()
  } catch {
    guard.close()
    throw Error(
      'The service is already running or its folder is busy. Use check to see its status.',
    )
  }
}
