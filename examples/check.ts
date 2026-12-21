import { createInterface } from 'node:readline/promises'
import { Network, sync } from '../dist/protocol/network.js'
import { challenge } from '../dist/protocol/membership.js'
const [url, root, origin] = process.argv.slice(2)
if (!url || !root || !origin)
  throw Error('Pass the relay URL, the root public key and your HTTPS origin.')
const check = challenge(origin)
console.log('In 302.social open Settings → Verify for another app and paste this request.')
console.log(JSON.stringify(check.request))
const io = createInterface({ input: process.stdin, output: process.stdout })
try {
  const proof = JSON.parse(await io.question('Paste the response here > '))
  const net = new Network()
  await sync(net, url)
  console.log(await check.check(proof, net, root))
} finally {
  io.close()
}
