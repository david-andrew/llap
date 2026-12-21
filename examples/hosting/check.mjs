// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { randomBytes } from 'node:crypto'
import { readResponse } from '../../protocol/codec.js'
import { id } from '../../protocol/fields.js'

// A boot label is public, ephemeral and carries no permissions. It tells
// the operator if the address points to a different working installation.
export function markProcess(server) {
  const mark = randomBytes(16).toString('hex')
  server.prependListener('request', (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/events' && !req.headers.authorization)
      res.setHeader('LLAP-Instance', mark)
  })
  return mark
}

const letter = (response, header, value) =>
  response.headers
    .get(header)
    ?.toLowerCase()
    .split(',')
    .map((v) => v.trim())
    .includes(value)
export async function checkAddress(
  { site, origin, port },
  mark,
  signal = AbortSignal.timeout(12000),
) {
  async function request(base, path, init = {}) {
    try {
      return await fetch(base + path, {
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal,
        ...init,
        headers: { Origin: site, ...init.headers },
      })
    } catch {
      throw Error(
        base === origin
          ? 'The service address did not answer securely. Check the spelling, HTTPS and the connection to port ' +
              port +
              '.'
          : 'The local service did not answer. Start it first and leave its terminal open.',
      )
    }
  }
  function cors(r) {
    if (![site, '*'].includes(r.headers.get('Access-Control-Allow-Origin')))
      throw Error('The website cannot read the response. Check the proxy’s cross-origin headers.')
  }
  async function label(base) {
    const r = await request(base, '/v1/events')
    await r.body?.cancel()
    if (r.status !== 401 || !/^Bearer\b/i.test(r.headers.get('WWW-Authenticate') ?? ''))
      throw Error(
        'This address did not require an invitation. Keep the service private and check the destination.',
      )
    cors(r)
    const value = r.headers.get('LLAP-Instance')
    if (!value || !/^[0-9a-f]{32}$/.test(value))
      throw Error(
        'The service could not identify this installation. Check the address and proxy response headers.',
      )
    return value
  }
  const local = mark ?? (await label('http://127.0.0.1:' + port))
  if ((await label(origin)) !== local)
    throw Error(
      'This address reaches a different service. Check the computer and port before sharing a link.',
    )
  for (const [path, method] of [
    ['/v1/updates', 'GET'],
    ['/v1/events', 'POST'],
  ]) {
    const r = await request(origin, path, {
      method: 'OPTIONS',
      headers: {
        'Access-Control-Request-Method': method,
        'Access-Control-Request-Headers': 'authorization, content-type',
      },
    })
    await r.body?.cancel()
    cors(r)
    if (
      !r.ok ||
      !letter(r, 'Access-Control-Allow-Headers', 'authorization') ||
      !letter(r, 'Access-Control-Allow-Headers', 'content-type') ||
      !letter(r, 'Access-Control-Allow-Methods', method.toLowerCase())
    )
      throw Error(
        'The proxy is blocking the website’s update requests. Check OPTIONS and authorization headers.',
      )
  }
  // Ask the same public question as a new browser. Never send a profile,
  // invitation or session token. The unanswered challenge expires on its own.
  const response = await request(origin, '/v1/access/challenge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  cors(response)
  const challenge = await readResponse(response, 4096)
  if (
    challenge?.origin !== origin ||
    !id(challenge.nonce) ||
    !Number.isSafeInteger(challenge.until) ||
    challenge.until <= Date.now() ||
    challenge.until > Date.now() + 240000
  )
    throw Error('Check that the address and clock are correct on the service computer.')
}
