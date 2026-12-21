// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { maxBundleBytes, maxBatch, parseJson, readBounded, utf } from './codec.js'
import { id, matches, literal } from './fields.js'
import { wireOf } from './network.js'

const chunkSize = 12000
const maxBuffered = 256 * 1024
const maxQueued = 2 * maxBundleBytes
const maxPacket = 36 * 1024 * 1024
const maxHeader = 192
const size = (n) => Number.isSafeInteger(n) && n >= 1 && n <= maxPacket
const kind = (v) => typeof v === 'string' && /^[a-z][a-z0-9.-]{0,31}$/.test(v)
const header = { v: literal(1), type: kind, bytes: size, gzip: (b) => typeof b === 'boolean' }

async function room(channel) {
  if (channel.readyState !== 'open') throw Error('Peer disconnected.')
  if (channel.bufferedAmount <= maxBuffered) return
  await new Promise((resolve, reject) => {
    function stop(e) {
      clearTimeout(timer)
      channel.removeEventListener('bufferedamountlow', stop)
      channel.removeEventListener('close', stop)
      if (e?.type === 'bufferedamountlow') resolve()
      else reject(Error('The peer stopped receiving.'))
    }
    const timer = setTimeout(stop, 30000)
    channel.addEventListener('bufferedamountlow', stop)
    channel.addEventListener('close', stop)
    if (channel.bufferedAmount <= channel.bufferedAmountLowThreshold)
      stop({ type: 'bufferedamountlow' })
  })
}
export function frames(channel, onPacket, onFailure, allowHeader = () => true) {
  let inbound = Promise.resolve(),
    outbound = Promise.resolve(),
    pending,
    buffered = 0,
    queued = 0,
    closed = false
  channel.bufferedAmountLowThreshold = maxBuffered / 2
  channel.binaryType = 'arraybuffer'
  function close(error) {
    if (closed) return
    closed = true
    pending = null
    channel.onmessage = null
    channel.close()
    if (error) onFailure(error)
  }
  async function deliver(meta, parts) {
    if (closed) return
    const blob = new Blob(parts)
    const stream = meta.gzip
      ? blob.stream().pipeThrough(new DecompressionStream('gzip'))
      : blob.stream()
    const raw = await readBounded(stream, maxPacket)
    if (!closed) await onPacket(meta.type, new TextDecoder('utf-8', { fatal: true }).decode(raw))
  }
  channel.onmessage = ({ data }) => {
    try {
      if (closed) return
      if (typeof data === 'string') {
        if (pending) throw Error('Interleaved update.')
        const meta = parseJson(data, maxHeader)
        if (
          !matches(meta, header) ||
          buffered + meta.bytes > maxQueued ||
          queued >= 32 ||
          !allowHeader(meta)
        )
          throw Error('Invalid frame header.')
        pending = { meta, parts: [], left: meta.bytes }
        buffered += meta.bytes
        return
      }
      if (
        !pending ||
        !(data instanceof ArrayBuffer) ||
        data.byteLength !== Math.min(pending.left, chunkSize)
      )
        throw Error('Invalid update fragment.')
      pending.parts.push(data)
      pending.left -= data.byteLength
      if (!pending.left) {
        const { meta, parts } = pending
        pending = null
        queued++
        inbound = inbound
          .then(() => deliver(meta, parts))
          .catch(close)
          .finally(() => {
            buffered -= meta.bytes
            queued--
          })
      }
    } catch (error) {
      close(error)
    }
  }
  let waiting = 0
  function send(type, text, gzip = false) {
    if (
      closed ||
      !kind(type) ||
      typeof text !== 'string' ||
      !size(text.length) ||
      waiting + text.length > maxQueued
    )
      return Promise.reject(Error('This transfer will not fit in the queue.'))
    waiting += text.length
    const job = outbound
      .then(async () => {
        if (closed) throw Error('Connection closed.')
        const raw = utf(text)
        if (!size(raw.length)) throw Error('Transfer too large.')
        const data = gzip
          ? await readBounded(
              new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip')),
              maxPacket,
            )
          : raw
        await room(channel)
        channel.send(JSON.stringify({ v: 1, type, bytes: data.length, gzip }))
        for (let i = 0; i < data.length; i += chunkSize) {
          await room(channel)
          channel.send(data.subarray(i, i + chunkSize))
        }
      })
      .finally(() => {
        waiting -= text.length
      })
    outbound = job.catch(close)
    return job
  }
  return Object.freeze({ send, close })
}

// The inventory is just a hint. Signed records, dependencies and the receiver's
// current view decide what to accept. Never resolve a fork by largest log.
export function inventory(net) {
  if (net.events.size > maxBatch) throw Error('Too many records to exchange at once.')
  return JSON.stringify([...net.events.keys()])
}
export function knownIds(text) {
  const ids = parseJson(text, maxBatch * 48)
  if (
    !Array.isArray(ids) ||
    ids.length > maxBatch ||
    !ids.every(id) ||
    new Set(ids).size !== ids.length
  )
    throw Error('Invalid list of records.')
  return new Set(ids)
}
export function missing(net, known) {
  const records = []
  for (const [key, e] of net.events)
    if (!known.has(key)) {
      records.push(wireOf(e))
      if (records.length > maxBatch) throw Error('Too many records to exchange at once.')
    }
  return records.length ? JSON.stringify(records) : null
}
export async function reconcile(net, text) {
  const changes = parseJson(text, maxBundleBytes)
  if (!Array.isArray(changes) || changes.length > maxBatch) throw Error('Invalid record batch.')
  const next = net.copy()
  const received = []
  for (const wire of changes) {
    const count = next.events.size
    const event = await next.replay(wire)
    if (next.events.size !== count) received.push(event.id)
  }
  return { next, received }
}
