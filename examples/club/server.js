// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { connectionCheck, connectionPolicy } from '../../protocol/connection.js'
import { validOrigin } from '../../protocol/membership.js'
import { encode } from '../../protocol/events.js'
import { parseJson } from '../../protocol/codec.js'
import { Network, sync } from '../../protocol/network.js'
import { sourceAddress } from '../../protocol/sources.js'
import { fileReader } from '../network-file.js'

// This example serves exactly the files needed for the approval flow.
// Keep server code, the network and the protected response off the web root.
const files = new Map()
function asset(url, path, mime = 'text/javascript') {
  files.set(url, { bytes: readFileSync(new URL(path, import.meta.url)), mime })
}
asset('/', './index.html', 'text/html')
asset('/client.js', './client.js')
for (const name of ['approval', 'membership', 'events', 'fields', 'codec']) {
  const url = '/protocol/' + name + '.js'
  asset(url, '../..' + url)
}

export function relayReader(base) {
  const url = sourceAddress(base)
  const net = new Network()
  let updating
  return async () => {
    updating ??= sync(net, url, net.events.size).finally(() => {
      updating = undefined
    })
    await updating
    return net
  }
}

const name = '__Host-llap-check='
const maxBody = 4096
async function receive(req) {
  if (Number(req.headers['content-length']) > maxBody) throw Error('Too large')
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBody) throw Error('Too large')
    chunks.push(chunk)
  }
  return parseJson(Buffer.concat(chunks), maxBody)
}

export function createClub({ origin, provider = 'https://302.social', policy, loadNetwork }) {
  const rules = connectionPolicy(policy)
  if (!validOrigin(origin) || !validOrigin(provider) || typeof loadNetwork !== 'function')
    throw Error('Set the HTTPS origins and the network reader.')
  const pin = loadNetwork.pin
  if (pin && rules.root !== pin.root)
    throw Error('Use the starting profile from your network file settings.')
  const pending = new Map()

  return async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    )
    if (req.method === 'GET' && files.has(req.url)) {
      const { bytes, mime } = files.get(req.url)
      res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' })
      return res.end(bytes)
    }
    if (req.url === '/favicon.ico') return res.writeHead(204).end()
    function reply(status, data = {}) {
      req.resume()
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(data))
    }
    if (req.method !== 'POST' || !['/api/start', '/api/check', '/api/cancel'].includes(req.url))
      return reply(404)
    if (
      req.headers.origin !== origin ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')
    )
      return reply(403)
    if (req.headers['content-type'] !== 'application/json' || req.headers['content-encoding'])
      return reply(415)

    const ids = (req.headers.cookie ?? '')
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s.startsWith(name))
    if (ids.length > 1) return reply(400)
    const session = ids[0]?.slice(name.length)
    const now = Date.now()
    for (const [key, check] of pending) if (check.request.until <= now) pending.delete(key)
    const check = pending.get(session)
    // Take the single-use entry synchronously, before any asynchronous work.
    pending.delete(session)
    if (pin && now >= pin.until && req.url !== '/api/cancel') return reply(503)
    if (req.url !== '/api/start' && !check) return reply(401)
    let body
    try {
      body = await receive(req)
    } catch {
      return reply(400)
    }
    if (req.url === '/api/start') {
      if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).length)
        return reply(400)
      if (pending.size >= 512) return reply(503)
      const key = encode(crypto.getRandomValues(new Uint8Array(32)))
      const next = connectionCheck(origin, rules)
      pending.set(key, next)
      res.setHeader(
        'Set-Cookie',
        name + key + '; Secure; HttpOnly; Path=/; SameSite=Strict; Max-Age=300',
      )
      return reply(200, {
        request: next.request,
        provider,
        minimum: rules.minimum,
        days: rules.days,
        ...(pin ? { fileUntil: pin.until } : {}),
      })
    }
    if (req.url === '/api/cancel') return reply(200)
    let unavailable = false
    try {
      const { allowed } = await check.check(body, async () => {
        try {
          return await loadNetwork()
        } catch (e) {
          unavailable = true
          throw e
        }
      })
      // A one-off action. Do not return the route, reports, key or a reusable pass.
      if (pin && Date.now() >= pin.until) return reply(503)
      return reply(
        200,
        allowed
          ? { allowed, notice: 'Saturday garden shift · Meet at the greenhouse at 10.' }
          : { allowed },
      )
    } catch {
      return reply(unavailable ? 503 : 400)
    }
  }
}

export function configuredClub(env) {
  const { APP_ORIGIN, ROOT, PROVIDER, RELAY, MINIMUM = '1', DAYS, LLAP_FILE, LLAP_PIN } = env
  const fromFile = LLAP_FILE !== undefined || LLAP_PIN !== undefined
  if (fromFile && (RELAY !== undefined || ROOT !== undefined))
    throw Error('Choose either LLAP_FILE and LLAP_PIN or a relay and a starting key.')
  const loadNetwork = fromFile
    ? fileReader(LLAP_FILE, LLAP_PIN)
    : relayReader(RELAY ?? 'http://127.0.0.1:3020')
  return createClub({
    origin: APP_ORIGIN,
    provider: PROVIDER,
    policy: {
      root: fromFile ? loadNetwork.pin.root : ROOT,
      minimum: Number(MINIMUM),
      days: DAYS === undefined ? null : Number(DAYS),
    },
    loadNetwork,
  })
}
if (import.meta.main) {
  const { PORT = '3030', APP_ORIGIN } = process.env
  const club = configuredClub(process.env)
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, club).listen(
    Number(PORT),
    '127.0.0.1',
    () => {
      console.log(
        'Serve ' + APP_ORIGIN + ' by proxying to http://127.0.0.1:' + server.address().port,
      )
    },
  )
}
