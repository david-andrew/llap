// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { pushEndpoint } from './alerts.js'

function contactURI(value) {
  if (typeof value !== 'string' || value.length > 240) return false
  if (/^mailto:[a-zA-Z0-9_+.-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(value)) return true
  try {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.href === value
    )
  } catch {
    return false
  }
}
const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

// RFC 8292. This service key is unrelated to any member's LLAP keys. A single
// origin keeps it across restarts. Never return the private key to the client.
export function pushSender(db, contact, request = fetch) {
  if (!contactURI(contact)) throw Error('Choose an operator mailto: or HTTPS URL for PUSH_CONTACT.')
  db.exec(
    'CREATE TABLE IF NOT EXISTS push_identity(n INTEGER PRIMARY KEY CHECK(n=1),key BLOB NOT NULL)',
  )
  const stored = db.prepare('SELECT key FROM push_identity WHERE n=1')
  if (!stored.get()) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    db.prepare('INSERT OR IGNORE INTO push_identity(n,key) VALUES(1,?)').run(
      privateKey.export({ type: 'pkcs8', format: 'der' }),
    )
  }
  const privateKey = createPrivateKey({ key: stored.get().key, type: 'pkcs8', format: 'der' })
  const { x, y, crv } = createPublicKey(privateKey).export({ format: 'jwk' })
  if (crv !== 'P-256') throw Error('Check the stored Web Push key.')
  const key = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x, 'base64url'),
    Buffer.from(y, 'base64url'),
  ]).toString('base64url')
  function authorization(aud) {
    const header = part({ typ: 'JWT', alg: 'ES256' })
    const claims = part({ aud, exp: Math.floor(Date.now() / 1000) + 3600, sub: contact })
    const value = header + '.' + claims
    const signature = sign('sha256', Buffer.from(value), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    })
    return 'vapid t=' + value + '.' + signature.toString('base64url') + ', k=' + key
  }
  async function send(endpoint, signal) {
    if (!pushEndpoint(endpoint)) throw Error('Unsupported push service.')
    const response = await request(endpoint, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      // No payload. The browser decides what fixed generic notice to show.
      headers: {
        Authorization: authorization(new URL(endpoint).origin),
        TTL: '3600',
        Topic: 'llap-inbox',
        Urgency: 'normal',
      },
    })
    void response.body?.cancel().catch(() => {})
    return response.status
  }
  return { key, send }
}
