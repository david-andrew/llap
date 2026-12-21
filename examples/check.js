// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { createInterface } from 'node:readline/promises'
import { Network, sync } from '../protocol/network.js'
import { connectionCheck } from '../protocol/connection.js'
import { parseJson } from '../protocol/codec.js'
const [url, root, origin, minimum = '1', days] = process.argv.slice(2)
if (!url || !root || !origin)
  throw Error('Pass the relay URL, the root public key and your HTTPS origin.')
const check = connectionCheck(origin, {
  root,
  minimum: Number(minimum),
  days: days === undefined ? null : Number(days),
})
console.log('In 302.social open Settings → Verify for another app and paste this request.')
console.log(JSON.stringify(check.request))
const io = createInterface({ input: process.stdin, output: process.stdout })
try {
  const proof = parseJson(await io.question('Paste the response here > '), 4096)
  const result = await check.check(proof, async () => {
    const net = new Network()
    await sync(net, url)
    return net
  })
  console.log(result)
} finally {
  io.close()
}
