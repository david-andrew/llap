// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { frames } from './channel.js'
import { id } from './fields.js'

// Only on a previously authenticated connection. Request a signed record
// by ID, never an arbitrary digest or URL. The application rechecks access
// and verifies bytes against the signed reference before making them visible.
export const contentLabel = 'llap-public/1'
const maxText = 682668 // 512000 bytes as padded base64
const maxRequests = 8
export function contentChannel(pc, { allowed, provide, receive }) {
  const requested = new Set()
  const served = new Set()
  let inbound,
    outbound,
    pending,
    stopped = false
  const ready = () => !stopped && allowed()
  function close() {
    stopped = true
    inbound?.close()
    outbound?.close()
  }
  const valid = (channel) =>
    channel.label === contentLabel &&
    channel.ordered &&
    !channel.negotiated &&
    channel.protocol === '' &&
    channel.maxPacketLifeTime == null &&
    channel.maxRetransmits == null
  // Each side can initiate one ordered request stream. A missing file or
  // client without this extension must never close the parent connection.
  function accept(channel) {
    if (inbound || !valid(channel) || !ready()) return channel.close()
    inbound = frames(
      channel,
      async (_, key) => {
        if (!ready() || !id(key) || served.has(key) || served.size >= maxRequests)
          return inbound.close()
        served.add(key)
        const text = await provide(key)
        if (!ready()) return inbound.close()
        if (text === undefined) return inbound.send('miss', key)
        if (typeof text !== 'string' || !text.length || text.length > maxText)
          return inbound.close()
        await inbound.send('file', key + text)
      },
      () => {},
      (m) => !m.gzip && m.type === 'get' && m.bytes === 43,
    )
    channel.onerror = () => inbound.close()
  }
  const queue = []
  function pump() {
    if (!ready() || pending || !queue.length || outbound.channel.readyState !== 'open') return
    pending = queue.shift()
    void outbound.stream.send('get', pending).catch(() => outbound.close())
  }
  function request(key) {
    if (!ready() || !id(key) || requested.has(key) || requested.size >= maxRequests) return
    requested.add(key)
    queue.push(key)
    if (!outbound) {
      try {
        const channel = pc.createDataChannel(contentLabel, { ordered: true })
        const stream = frames(
          channel,
          async (type, text) => {
            if (!ready() || !pending || text.slice(0, 43) !== pending) return stream.close()
            if (type === 'file') await receive(pending, text.slice(43))
            pending = null
            pump()
          },
          () => {},
          (m) =>
            !m.gzip &&
            ((m.type === 'miss' && m.bytes === 43) ||
              (m.type === 'file' && m.bytes > 43 && m.bytes <= maxText + 43)),
        )
        outbound = { channel, stream, close: () => stream.close() }
        channel.onopen = pump
        channel.onerror = () => stream.close()
      } catch {
        stopped = true
        return
      }
    }
    pump()
  }
  return { request, accept, close }
}
