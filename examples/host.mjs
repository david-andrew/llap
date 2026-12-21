// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { home } from './hosting/config.mjs'
import { inspect, start } from './hosting/run.mjs'

const help = `Host a small invitation-only group on Linux
  node examples/host.mjs start https://group.example.org
  node examples/host.mjs start
  node examples/host.mjs check
  node examples/host.mjs renew
  node examples/host.mjs backup NEW_FOLDER
  node examples/host.mjs verify BACKUP_FOLDER
  node examples/host.mjs restore BACKUP_FOLDER
  node examples/host.mjs resume

On first start, supply the service's own HTTPS address. Point it to
127.0.0.1:3021. Members use the website. Keep your data folder private.
Renew replaces an unclaimed first link. It cannot add a second organizer.

Add --local to a command to practice in a separate folder with both
the website and service on this computer. See the hosting guide.`
async function main(args) {
  if (args.includes('--help') || args[0] === 'help') return console.log(help)
  if (!process.getuid)
    throw Error('This starter is for Linux. See the manual relay instructions for other systems.')
  process.umask(0o077)
  const local = args.includes('--local')
  const [action = 'start', value, ...rest] = args.filter((a) => a !== '--local')
  if (rest.length) throw Error(help)
  const group = home(local)
  if (action === 'start') {
    let address = value
    if (!local && !address && !existsSync(group.settings) && process.stdin.isTTY) {
      const prompt = createInterface({ input: process.stdin, output: process.stdout })
      try {
        console.log(
          'This computer can hold updates for friends who use the site at different times.',
        )
        console.log('Use its own HTTPS address. The service listens only on this computer.')
        address = await prompt.question('What address will reach the service? ')
      } finally {
        prompt.close()
      }
    }
    if (!local && !address && !existsSync(group.settings)) throw Error(help)
    const instance = await start(group, local, address)
    for (const event of ['SIGTERM', 'SIGINT'])
      process.once(event, async () => {
        await instance.stop()
        console.log('Stopped. Start again in the same folder to keep your group.')
      })
    return
  }
  if ((action === 'check' || action === 'renew') && !value)
    return inspect(group, local, action === 'renew')
  if (
    (['backup', 'verify', 'restore'].includes(action) && value) ||
    (action === 'resume' && !value)
  ) {
    const { snapshot } = await import('./hosting/snapshots.mjs')
    return snapshot(action, group, local, value)
  }
  throw Error(help)
}
if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(
      error.code === 'EACCES'
        ? 'The service cannot use this folder. Check its owner and permissions.'
        : error.message,
    )
    process.exitCode = 1
  }
}
