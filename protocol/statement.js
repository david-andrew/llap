// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { utf, canon, encode, decode } from './events.js'

export const label = (name, payload) => 'llap.' + name + '.v1\n' + canon(payload)
export async function signed(name, me, data) {
  data = structuredClone(data)
  const secret = await crypto.subtle.importKey('pkcs8', decode(me.signKey), 'Ed25519', false, [
    'sign',
  ])
  const sig = await crypto.subtle.sign('Ed25519', secret, utf(label(name, data)))
  return Object.freeze({ ...data, sig: encode(new Uint8Array(sig)) })
}
export async function validate(name, key, { sig, ...data }) {
  data = structuredClone(data)
  const pub = await crypto.subtle.importKey('raw', decode(key), 'Ed25519', false, ['verify'])
  if (!(await crypto.subtle.verify('Ed25519', pub, decode(sig), utf(label(name, data)))))
    throw Error('Could not verify this signature.')
}
