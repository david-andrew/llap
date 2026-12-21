// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { open } from 'node:fs/promises'
import { maxBundleBytes } from '../protocol/codec.js'
import { networkFile } from '../protocol/network-file.js'

// Only the operator sets this path. Never derive it from an HTTP request.
export function fileReader(path, pin) {
  if (typeof path !== 'string' || !path)
    throw Error('Set the path to a signed public network file.')
  return networkFile(pin, () => readNetworkFile(path))
}
export async function readNetworkFile(path) {
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || !info.size || info.size > maxBundleBytes)
      throw Error('Choose a signed update file up to 24 MiB.')
    const bytes = new Uint8Array(info.size + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length !== info.size) throw Error('The network file changed while reading it.')
    return bytes.subarray(0, length)
  } finally {
    await handle.close()
  }
}
