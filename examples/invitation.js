// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { DatabaseSync } from 'node:sqlite'
import { open, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { accessStore } from '../protocol/access-store.js'
import { accessOrigin, invitationText } from '../protocol/relay-access.js'

// Local operator only. Keep links out of terminal transcripts and HTTP logs.
// Use a new, private file outside any publicly served directory.
export async function setupInvitation(args) {
  const [action, file, origin, site, output] = args
  const host = action === '--host-link' && args.length === 5
  const revoke = action === '--remove-profile' && args.length === 4
  if (
    (!host && !revoke) ||
    !file ||
    !accessOrigin(origin) ||
    (host && (!accessOrigin(site) || !output))
  )
    throw Error(
      'Use --host-link database relay-origin app-origin new-file or --remove-profile database relay-origin profile-id.',
    )
  if (revoke && !existsSync(file)) throw Error('Choose the existing database.')
  const target = host ? await open(output, 'wx', 0o600) : null
  let db,
    complete = false
  try {
    db = new DatabaseSync(file)
    if (
      revoke &&
      !db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='relay_mode'").get()
    )
      throw Error('Choose an invitation-only relay.')
    const store = accessStore(db, null, origin)
    if (host) {
      const link = site + '/#' + invitationText(store.issue({ host: true }))
      await target.writeFile(link + '\n')
      await target.sync()
      complete = true
      return 'Host invitation saved. Open the private file on the intended device within 24 hours.'
    }
    if (!store.revoke(site)) throw Error('This profile does not have active access.')
    return 'Removed this profile’s access to the service. Old copies and signed records are unchanged.'
  } finally {
    db?.close()
    if (target) {
      await target.close()
      if (!complete) await unlink(output)
    }
  }
}
if (import.meta.main) {
  try {
    process.umask(0o077)
    console.log(await setupInvitation(process.argv.slice(2)))
  } catch (error) {
    console.error(error.code === 'EEXIST' ? 'Choose a new file for the invitation.' : error.message)
    process.exitCode = 1
  }
}
