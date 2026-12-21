// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Local relying-party settings. The file and its pin must come from the
// operator, independently of the person presenting the account proof.
import { id, instant, matches } from './fields.js'
import { parseJson, maxBundleBytes } from './codec.js'
import { unpack } from './transfer.js'

function current(pin) {
  if (Date.now() >= pin.until) throw Error('This network file expired. Choose a fresh export.')
}
export function networkPin(input) {
  const value = typeof input === 'string' ? parseJson(input, 512) : input
  if (!matches(value, { root: id, tip: id, until: instant }) || value.until > 8640000000000000)
    throw Error('Choose the starting profile, exact network checkpoint and a deadline.')
  const pin = Object.freeze({ root: value.root, tip: value.tip, until: value.until })
  current(pin)
  return pin
}

// Reopen the selected file when a decision is needed. Reuse previous
// verification only for identical bytes. No last-known-good fallback if
// the file disappears, expires or changes. The returned view is local.
export function networkFile(settings, read) {
  const pin = networkPin(settings)
  if (typeof read !== 'function') throw Error('Choose a reader for your network file.')
  let previous, stored, updating
  async function refresh() {
    const raw = await read()
    if (!(raw instanceof Uint8Array) || !raw.length || raw.length > maxBundleBytes)
      throw Error('Choose a signed public network file of at most 24 MiB.')
    const bytes = new Uint8Array(raw)
    if (
      !previous ||
      previous.length !== bytes.length ||
      !previous.every((v, i) => v === bytes[i])
    ) {
      const { net, sender } = await unpack(bytes)
      if (sender !== pin.root || net.tip !== pin.tip)
        throw Error('The file does not match your starting profile and network checkpoint.')
      previous = bytes
      stored = net
    }
    return stored
  }
  async function load() {
    current(pin)
    updating ??= refresh().finally(() => {
      updating = undefined
    })
    const net = (await updating).copy()
    current(pin)
    return net
  }
  return Object.freeze(Object.assign(load, { pin }))
}
