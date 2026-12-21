// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { matches, id, signature, instant, string, literal } from './fields.js'
import { canon, decode, encode, utf } from './events.js'

export function validOrigin(value) {
  if (!string(240)(value)) return false
  try {
    const url = new URL(value)
    return url.origin === value && url.protocol === 'https:'
  } catch {
    return false
  }
}
const schema = { v: literal(1), origin: validOrigin, nonce: id, until: instant }
const proof = { request: (v) => matches(v, schema), id, sig: signature }
// This only checks the response shape and the intended request. The relying
// service must still check the signature, one-use state and graph itself.
export function matchingProof(request, input) {
  const copy = structuredClone(input)
  if (!matches(copy, proof)) throw Error('Invalid verification response.')
  if (canon(copy.request) !== canon(request))
    throw Error('This answer belongs to a different request.')
  return copy
}
const message = (request, id) => utf('llap.membership.v1\n' + canon({ request, id }))
export function readRequest(value) {
  const data = structuredClone(value)
  if (!matches(data, schema))
    throw Error('Paste the complete verification request from the other app.')
  if (data.until <= Date.now() || data.until > Date.now() + 6 * 60_000)
    throw Error('This request is out of date. Ask for a new one.')
  return data
}
export async function answerRequest(me, value) {
  if (me.device) throw Error('Use the original device for an account-control proof.')
  const request = readRequest(value)
  const key = await crypto.subtle.importKey('pkcs8', decode(me.signKey), 'Ed25519', false, ['sign'])
  const sig = await crypto.subtle.sign('Ed25519', key, message(request, me.id))
  return { id: me.id, request, sig: encode(new Uint8Array(sig)) }
}

// Retain the returned verifier in the requesting session. Never reconstruct
// expected request data from a proof supplied by the claimant.
export function challenge(origin) {
  const request = Object.freeze(
    readRequest({
      v: 1,
      origin,
      nonce: encode(crypto.getRandomValues(new Uint8Array(32))),
      until: Date.now() + 300000,
    }),
  )
  let consumed = false
  async function verify(input) {
    const { id, sig } = matchingProof(request, input)
    const pub = await crypto.subtle.importKey('raw', decode(id), 'Ed25519', false, ['verify'])
    if (!(await crypto.subtle.verify('Ed25519', pub, decode(sig), message(request, id))))
      throw Error('Could not verify account control.')
    readRequest(request)
    if (consumed) throw Error('Already used.')
    consumed = true
    return id
  }
  return {
    request,
    verify,
    async check(input, net, root) {
      const id = await verify(input)
      const path = net.paths(root).get(id)
      return { id, connected: !!path, hops: path ? path.length - 1 : null }
    },
  }
}
