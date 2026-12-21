// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { createInterface } from 'node:readline/promises'
import { Network, sync } from '../protocol/network.js'
import { connectionCheck } from '../protocol/connection.js'
import { parseJson } from '../protocol/codec.js'
import { fileReader } from './network-file.js'
const args = process.argv.slice(2)
const useFile = args[0] === '--file'
if (useFile) args.shift()
const [url, settings, origin, minimum = '1', days] = args
if (!url || !settings || !origin)
  throw Error(
    useFile
      ? 'Pass --file, your network file, your settings and your HTTPS origin.'
      : 'Pass the relay URL, the root public key and your HTTPS origin.',
  )
const source = useFile
  ? fileReader(url, settings)
  : async () => {
      const net = new Network()
      await sync(net, url)
      return net
    }
if (useFile)
  console.log(
    'Using a fixed network file until ' +
      new Date(source.pin.until).toISOString() +
      '. It can miss later changes.',
  )
const check = connectionCheck(origin, {
  root: useFile ? source.pin.root : settings,
  minimum: Number(minimum),
  days: days === undefined ? null : Number(days),
})
console.log('In 302.social open Settings → Verify for another app and paste this request.')
console.log(JSON.stringify(check.request))
const io = createInterface({ input: process.stdin, output: process.stdout })
try {
  const proof = parseJson(await io.question('Paste the response here > '), 4096)
  const result = await check.check(proof, source)
  console.log(result)
} finally {
  io.close()
}
