// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { id } from './fields.js'
import { endpoint } from './live.js'

// A receipt means a particular receiving device reported saving the record.
// It is private to an authenticated channel and confers no graph privileges.
export const receiptLabel = 'llap-saved/1'
const recent = 64
const remember = (set, key) => {
  set.add(key)
  if (set.size > recent) set.delete(set.values().next().value)
}

// Both sides independently check the sender slot, the destination key,
// the active record and every pair in the roster at the time of use.
export function receiptOwner(net, key, sender, recipient) {
  const e = net?.events.get(key)
  if (
    e?.body.type !== 'mail' ||
    (e.grant ?? e.author) !== sender ||
    net.withdrawn.has(key) ||
    net.archived.has(key) ||
    endpoint(net, sender)?.owner !== e.author
  )
    return
  const target = endpoint(net, recipient)
  if (
    !target ||
    target.owner === e.author ||
    !e.body.members.includes(target.owner) ||
    !e.body.box.keys.some((key) => key.slot === recipient) ||
    !net.canConverse(e.body.members)
  )
    return
  return target.owner
}

// Attach only to an authenticated, ordinary live peer. network() returns
// the local graph while that exact connection is authorized, else null.
// Consent is local to this device and governs sending, never reading.
export function receipts(pc, { local, remote, network, share, confirmed }) {
  const offered = new Set(),
    pending = new Set()
  let incoming,
    outgoing,
    stopped = false
  function flush() {
    if (stopped || outgoing?.readyState !== 'open') return
    try {
      const net = network()
      if (!net || !share()) return
      for (const key of pending) {
        if (outgoing.bufferedAmount >= recent * 43) break
        if (receiptOwner(net, key, remote, local)) outgoing.send(key)
      }
    } catch {
      // A device may support the normal exchange but lack this extension.
      outgoing.close()
    } finally {
      pending.clear()
    }
  }
  return Object.freeze({
    // Call for records actually offered over this connection, never for
    // inventory entries or records another participant forwarded.
    offer(e) {
      if (
        !stopped &&
        e.body.type === 'mail' &&
        (e.grant ?? e.author) === local &&
        e.body.box.keys.some((key) => key.slot === remote)
      )
        remember(offered, e.id)
    },
    // Call only after the local durable transaction has succeeded.
    saved(keys) {
      if (stopped || !share() || !keys.length) return
      const net = network()
      if (!net || (outgoing && !['connecting', 'open'].includes(outgoing.readyState))) return
      const latest = []
      for (let i = keys.length - 1; i >= 0 && latest.length < recent; i--) {
        const key = keys[i]
        if (receiptOwner(net, key, remote, local)) latest.push(key)
      }
      for (const key of latest.reverse()) remember(pending, key)
      if (!pending.size) return
      if (!outgoing) {
        try {
          outgoing = pc.createDataChannel(receiptLabel, { ordered: true })
        } catch {
          pending.clear()
          return
        }
        outgoing.onopen = flush
        outgoing.onmessage = outgoing.onerror = () => outgoing.close()
        outgoing.onclose = () => pending.clear()
      }
      flush()
    },
    // DCEP opens a separate one-way stream. A peer without support closes
    // it. Never change the ordered history stream or send fallback records.
    accept(channel) {
      if (
        stopped ||
        incoming ||
        !network() ||
        channel.label !== receiptLabel ||
        channel.protocol !== '' ||
        channel.negotiated ||
        !channel.ordered ||
        channel.maxPacketLifeTime != null ||
        channel.maxRetransmits != null
      )
        return channel.close()
      incoming = channel
      channel.onerror = () => channel.close()
      channel.onmessage = ({ data }) => {
        if (stopped || channel.readyState !== 'open' || !id(data)) return channel.close()
        if (!offered.delete(data)) return
        const owner = receiptOwner(network(), data, local, remote)
        if (owner) confirmed(data, owner)
      }
    },
    close() {
      stopped = true
      offered.clear()
      pending.clear()
      incoming?.close()
      outgoing?.close()
    },
  })
}
