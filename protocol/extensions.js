// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { parseJson } from './codec.js'

/** Applications register their own parser. Incoming data never supplies code. */
export function extension(namespace, parse) {
  if (!/^[a-z][a-z0-9.-]{1,79}$/.test(namespace)) throw Error('Invalid extension namespace.')
  return {
    namespace,
    event(payload) {
      const data = JSON.stringify(parse(payload))
      if (!data || data.length > 4096) throw Error('Extension data is too large.')
      return { type: 'app', namespace, data }
    },
    read(net, viewer) {
      const paths = net.paths(viewer)
      const result = []
      for (const { body, author, id, time } of net.activeEvents()) {
        if (!paths.has(author) || body.type !== 'app' || body.namespace !== namespace) continue
        try {
          result.push({ author, id, time, value: parse(parseJson(body.data, 16384)) })
        } catch {
          /* Unknown version or invalid payload is not an application record. */
        }
      }
      return result
    },
  }
}
