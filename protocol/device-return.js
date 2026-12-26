// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Return a device approval directly to the new screen. A receipt is
// delivery only. The user must still check the second comparison and
// deliberately install the device. History travels only inside the approval.
import { approvalReceiver, approvalSender, freshNonce } from './live.js'
import { hostDeviceReturn, joinDeviceReturn } from './rendezvous.js'
import { frames } from './channel.js'
import { inspectApproval, maxDeviceFile } from './pairing.js'

const rooms = new WeakMap()
const problem = (reason) => {
  if (reason instanceof Error) return reason
  if (reason === 'away') return Error('Choose Receive directly on the new device first.')
  if (reason === 'busy') return Error('The meeting service is busy. Use the file or try again.')
  if (reason === 'timeout')
    return Error('The transfer timed out. Try a shared Wi-Fi network or use the file.')
  return Error('Couldn’t reach the other screen. Try the same Wi-Fi network or use the file.')
}

export async function receiveApproval(pending, options) {
  const route = await approvalReceiver(pending)
  if (!rooms.has(pending)) rooms.set(pending, freshNonce())
  return transfer(route, options, { pending })
}

export async function sendApproval(net, me, to, code, file, options) {
  const route = await approvalSender(net, me, to, code, file)
  return transfer(route, options, { file })
}

function transfer(route, options, { pending, file }) {
  const { signal, url, iceServers, ready, connected } = options
  const sending = !!file
  return new Promise((resolve, reject) => {
    const sockets = new AbortController()
    let finished = false,
      link,
      stream,
      received = false,
      verified,
      drain
    const timer = setTimeout(
      () => finish('timeout'),
      Math.max(0, Math.min(route.until - Date.now(), sending ? 120000 : 600000)),
    )
    const cancel = () => finish(new DOMException('Transfer cancelled.', 'AbortError'))
    const active = () => !finished && !signal?.aborted && route.valid()
    function finish(error) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      clearTimeout(drain)
      signal?.removeEventListener('abort', cancel)
      sockets.abort()
      stream?.close()
      link?.pc.close()
      if (error) reject(problem(error))
      else resolve(verified)
    }
    // Each direction carries exactly one frame. The approval is already
    // compressed inside the signed file and must fit its original bound.
    function allowHeader({ type, bytes, gzip }) {
      if (!active() || received || gzip) return false
      received = true
      return sending
        ? type === 'receipt' && bytes === route.hash.length
        : type === 'approval' && bytes <= maxDeviceFile
    }
    async function packet(type, value) {
      if (!active()) return finish('unavailable')
      if (sending) {
        if (type !== 'receipt' || value !== route.hash) return finish('invalid')
        return finish()
      }
      const approved = await inspectApproval(value, pending)
      if (
        !active() ||
        approved.me.id !== link.peer.key ||
        approved.net.people.get(approved.me.id)?.box !== link.peer.box
      )
        return finish('invalid')
      verified = approved
      await stream.send('receipt', route.hash)
      // Let the sender close after its receipt before releasing the channel.
      if (!finished) drain = setTimeout(() => finish(), 2500)
    }
    function opened(connection) {
      const { pc, channel } = connection
      if (link || !active() || channel.label !== 'llap-device/1' || pc.getTransceivers().length) {
        pc.close()
        if (!link) finish('invalid')
        return
      }
      link = connection
      sockets.abort()
      try {
        pc.ondatachannel = (event) => event.channel.close()
        const ended = () => finish(verified && active() ? undefined : 'disconnected')
        pc.onconnectionstatechange = () => {
          if (['disconnected', 'closed', 'failed'].includes(pc.connectionState)) ended()
        }
        channel.onclose = channel.onerror = ended
        stream = frames(channel, packet, finish, allowHeader)
        connected?.()
        if (sending && active()) void stream.send('approval', file).catch(finish)
      } catch (e) {
        finish(e)
      }
    }
    if (signal?.aborted) return cancel()
    if (!active()) return finish('unavailable')
    signal?.addEventListener('abort', cancel, { once: true })
    // A preconnected channel has already exchanged signed nearby codes.
    // It receives exactly the same file checks, limits and receipt.
    if (options.nearby) {
      opened(options.nearby)
      return
    }
    const settings = {
      url,
      iceServers,
      signal: sockets.signal,
      allow: () => active() && !link,
      ready,
      opened,
      ended: (reason) => {
        if (!link && reason) finish(reason)
      },
    }
    const attempt = sending
      ? joinDeviceReturn(route, settings)
      : hostDeviceReturn(route, rooms.get(pending), settings)
    void attempt.catch(finish)
  })
}
