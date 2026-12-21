// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { resolve, join, dirname } from 'node:path'
import { chmod, link, mkdtemp, rm, lstat } from 'node:fs/promises'
import { relay } from '../protocol/relay.js'
import { relaySettings } from '../protocol/capacity.js'
import { parseJson } from '../protocol/codec.js'
import { readNetworkFile } from './network-file.js'

async function fresh(path) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      await lstat(path + suffix)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    throw Error('Choose a new database name. Existing files are never replaced.')
  }
}

// Build privately on the same filesystem and only publish a name for the
// closed, verified database. Linking fails if another operator got there first.
export async function initializeRelay(input, destination, settings, limits) {
  const target = resolve(destination)
  await fresh(target)
  const file = await readNetworkFile(input)
  const dir = await mkdtemp(join(dirname(target), '.llap-'))
  try {
    const stage = join(dir, 'new.sqlite')
    const instance = await relay(stage, limits)
    try {
      await instance.initialize(file, settings)
    } finally {
      instance.close()
    }
    // Reopen and replay from disk before advertising a usable database.
    const verified = await relay(stage, limits)
    let count
    try {
      if (verified.net.tip !== settings.tip || !verified.net.people.has(settings.root))
        throw Error('Could not confirm the saved history.')
      count = verified.net.events.size
    } finally {
      verified.close()
    }
    await chmod(stage, 0o600)
    await fresh(target)
    await link(stage, target)
    return count
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    const [confirm, input, destination, settings, ...extra] = process.argv.slice(2)
    if (confirm !== '--public-history' || !input || !destination || !settings || extra.length)
      throw Error(
        'Use --public-history SIGNED_UPDATE.llap NEW.sqlite SETTINGS. Serving this file publishes the whole public history.',
      )
    const count = await initializeRelay(
      input,
      destination,
      parseJson(settings, 512),
      relaySettings(process.env),
    )
    console.log('Prepared ' + count + ' signed records. No server was started.')
    console.log(
      'Serving this database makes the full public history available to anyone who can reach the relay.',
    )
  } catch (error) {
    console.error('No new relay prepared. ' + error.message)
    process.exitCode = 1
  }
}
