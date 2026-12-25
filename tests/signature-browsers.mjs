// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Optional check. Run the published signature cases through the reference
// modules inside real browsers: `node tests/signature-browsers.mjs chromium=PATH
// firefox=PATH`. Each browser runs headless with a throwaway profile.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verify } from '../protocol/events.js'

const root = new URL('../', import.meta.url)
const { signatures } = JSON.parse(await readFile(new URL('docs/vectors.json', root), 'utf8'))
const page = `<!doctype html><meta charset=utf-8><script type=module>
import { verify, decode, utf, canon } from '/protocol/events.js'
const { signatures } = await (await fetch('/docs/vectors.json')).json()
const out = { agent: navigator.userAgent, rule: [], platform: [] }
for (const { wire } of signatures) {
  out.rule.push(await verify(wire).then(() => true, () => false))
  const { sig, ...data } = wire
  try {
    const key = await crypto.subtle.importKey('raw', decode(wire.author), 'Ed25519', false, ['verify'])
    out.platform.push(await crypto.subtle.verify('Ed25519', key, decode(sig), utf('llap.event.v1\\n' + canon(data))))
  } catch { out.platform.push(false) }
}
await fetch('/result', { method: 'POST', body: JSON.stringify(out) })
</script>`
const types = { js: 'text/javascript', json: 'application/json' }
async function run(name, binary) {
  const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'llap-' + name + '-'))
  let finish
  const result = new Promise((resolve) => (finish = resolve))
  const server = createServer(async (request, response) => {
    if (request.method === 'POST') {
      let body = ''
      for await (const chunk of request) body += chunk
      response.end()
      return finish(JSON.parse(body))
    }
    const path = request.url.split('?')[0]
    if (path === '/') return response.setHeader('Content-Type', 'text/html').end(page)
    if (!/^\/(protocol\/[\w-]+\.js|docs\/vectors\.json)$/.test(path))
      return response.writeHead(404).end()
    response.setHeader('Content-Type', types[path.split('.').pop()])
    response.end(await readFile(new URL('.' + path, root)))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/'
  const args =
    name === 'firefox'
      ? ['--headless', '--no-remote', '--profile', dir, url]
      : ['--headless', '--no-sandbox', '--disable-gpu', '--user-data-dir=' + dir, url]
  const child = spawn(binary, args, {
    stdio: 'ignore',
    env: { ...process.env, MOZ_HEADLESS: '1', DISPLAY: '', WAYLAND_DISPLAY: '' },
  })
  const timer = setTimeout(() => finish(null), 60000)
  const seen = await result
  clearTimeout(timer)
  child.kill()
  await once(child, 'exit')
  server.close()
  await rm(dir, { recursive: true, force: true })
  assert.ok(seen, name + ' did not answer')
  return seen
}

const expected = signatures.map(({ valid }) => valid)
const local = []
for (const { wire } of signatures) local.push(await verify(wire).then(() => true, () => false))
assert.deepEqual(local, expected, 'This runtime disagrees with the published cases')
console.log('This runtime: ' + expected.length + ' cases agree.')
for (const entry of process.argv.slice(2)) {
  const [name, binary] = entry.split('=')
  if (!['chromium', 'firefox'].includes(name) || !binary) throw Error('Use chromium=PATH or firefox=PATH.')
  const { agent, rule, platform } = await run(name, binary)
  assert.deepEqual(rule, expected, name + ' disagrees with the published cases')
  const loose = signatures.filter(({ valid }, i) => platform[i] !== valid).map(({ name }) => name)
  console.log(name + ' (' + agent + '): ' + rule.length + ' cases agree.')
  console.log(
    loose.length
      ? '  Its own library alone would differ on: ' + loose.join('; ') + '.'
      : '  Its own library alone gives the same answers.',
  )
}
