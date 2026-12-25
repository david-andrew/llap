// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Relay-local limits. They are not signed, exchanged or a part of link state.
import { maxBatch } from './codec.js'
import { wireOf } from './network.js'

export class HistoryLimit extends Error {}
// One profile reached its own allowance. The relay itself still has room.
export class AuthorLimit extends HistoryLimit {}
// A profile with no link on a public relay can publish itself, meet someone
// and share one photo. Anything more waits for a link.
export const unlinkedRecords = 64,
  unlinkedBytes = 512 * 1024
export const maxSubscribers = 256,
  maxSubmissions = 16
export function positiveLimit(value, name) {
  if (!Number.isSafeInteger(value) || value < 1)
    throw Error('Choose a positive integer for ' + name + '.')
  return value
}
export function relaySettings(env) {
  const options = {}
  if (env.MAX_RECORDS !== undefined)
    options.maxRecords = positiveLimit(Number(env.MAX_RECORDS), 'MAX_RECORDS')
  if (env.MAX_HISTORY_BYTES !== undefined)
    options.maxHistoryBytes = positiveLimit(Number(env.MAX_HISTORY_BYTES), 'MAX_HISTORY_BYTES')
  if (env.MAX_MEDIA_BYTES !== undefined)
    options.maxMediaBytes = positiveLimit(Number(env.MAX_MEDIA_BYTES), 'MAX_MEDIA_BYTES')
  if (env.MEDIA_DAYS !== undefined)
    options.mediaDays = positiveLimit(Number(env.MEDIA_DAYS), 'MEDIA_DAYS')
  for (const [name, key] of [
    ['MAX_UNLINKED_RECORDS', 'maxUnlinkedRecords'],
    ['MAX_UNLINKED_BYTES', 'maxUnlinkedBytes'],
    ['MAX_AUTHOR_RECORDS', 'maxAuthorRecords'],
    ['MAX_AUTHOR_BYTES', 'maxAuthorBytes'],
  ])
    if (env[name] !== undefined) options[key] = positiveLimit(Number(env[name]), name)
  if (env.PUSH_CONTACT !== undefined) options.pushContact = env.PUSH_CONTACT
  if (env.MEMORY_MIB !== undefined)
    options.memoryMiB = positiveLimit(Number(env.MEMORY_MIB), 'MEMORY_MIB')
  return options
}
export const safety = (body) =>
  body.type === 'cut' ||
  body.type === 'remove' ||
  (body.type === 'report' && body.reason === null) ||
  (body.type === 'device' && body.action === 'revoke')

export function historyBudget({
  maxRecords = maxBatch,
  maxHistoryBytes = 20 * 1024 * 1024,
  accessOrigin,
  maxUnlinkedRecords = accessOrigin ? Infinity : unlinkedRecords,
  maxUnlinkedBytes = accessOrigin ? Infinity : unlinkedBytes,
  maxAuthorRecords = Infinity,
  maxAuthorBytes = Infinity,
} = {}) {
  positiveLimit(maxRecords, 'maxRecords')
  positiveLimit(maxHistoryBytes, 'maxHistoryBytes')
  const heldRecords = Math.floor(maxRecords / 20),
    heldBytes = Math.floor(maxHistoryBytes / 20)
  const ordinaryRecords = maxRecords - heldRecords
  const ordinaryBytes = maxHistoryBytes - heldBytes
  let historyBytes = 0,
    capacityStops = 0,
    authorStops = 0
  // Per profile: everything it stored, and what it took from the held space.
  const authors = new Map()
  const usage = (author) => authors.get(author) ?? { records: 0, bytes: 0, held: 0, heldBytes: 0 }
  const full = (n, bytes) => n >= maxRecords || bytes >= maxHistoryBytes
  const reserved = (n, bytes) => n >= ordinaryRecords || bytes >= ordinaryBytes
  function reject(reason, own) {
    if (own) authorStops++
    else capacityStops++
    throw new (own ? AuthorLimit : HistoryLimit)(reason)
  }
  // The held space is split evenly, so one profile cannot spend another's.
  function count(tally, author, size, held) {
    const u = tally.get(author) ?? authors.get(author)
    tally.set(author, {
      records: (u?.records ?? 0) + 1,
      bytes: (u?.bytes ?? 0) + size,
      held: (u?.held ?? 0) + (held ? 1 : 0),
      heldBytes: (u?.heldBytes ?? 0) + (held ? size : 0),
    })
  }
  return {
    // Startup must preserve every stored record, even after lowering a limit.
    restore(wire, event, position) {
      const size = Buffer.byteLength(wire)
      historyBytes += size
      count(authors, event.author, size, position > ordinaryRecords || historyBytes > ordinaryBytes)
    },
    // No awaits between prepare and commit. A failed transaction consumes no
    // space and cannot advance a peer checkpoint. Count UTF-8 bytes on disk.
    // Pass `linked` for records a client submits. Records from a chosen peer
    // or an operator's file count against the relay alone.
    prepare(n, additions, linked) {
      let bytes = historyBytes
      const rows = []
      const tally = new Map()
      for (const event of additions) {
        const wire = JSON.stringify(wireOf(event))
        const size = Buffer.byteLength(wire)
        const mine = tally.get(event.author) ?? usage(event.author)
        bytes += size
        n++
        if (n > maxRecords || bytes > maxHistoryBytes)
          reject('This relay has reached its history limit. Contact the operator before retrying.')
        const held = n > ordinaryRecords || bytes > ordinaryBytes
        if (!safety(event.body)) {
          if (held)
            reject(
              'The relay is saving its remaining space for unlinking, device revocation and removals. Contact the operator.',
            )
          if (linked) {
            const known = linked(event.author)
            // A meet may use as much again, so a profile at its allowance can still link.
            const room = !known && event.body.type === 'meet' ? 2 : 1
            if (
              mine.records + 1 > room * (known ? maxAuthorRecords : maxUnlinkedRecords) ||
              mine.bytes + size > room * (known ? maxAuthorBytes : maxUnlinkedBytes)
            )
              reject(
                known
                  ? 'This profile has reached its share of this relay. Contact the operator.'
                  : 'Link with someone on this relay before adding more here.',
                true,
              )
          }
        } else if (held) {
          const profiles = Math.max(1, authors.size)
          if (
            mine.held + 1 > Math.max(1, Math.floor(heldRecords / profiles)) ||
            mine.heldBytes + size > Math.max(1024, Math.floor(heldBytes / profiles))
          )
            reject(
              'This profile has used its part of the space this relay keeps for unlinking, device revocation and removals. Contact the operator.',
              true,
            )
        }
        count(tally, event.author, size, held)
        rows.push(wire)
      }
      return {
        rows,
        commit() {
          historyBytes = bytes
          for (const [author, u] of tally) authors.set(author, u)
        },
      }
    },
    stats(events) {
      const usage = Math.max(events / maxRecords, historyBytes / maxHistoryBytes)
      const historyStatus = full(events, historyBytes)
        ? 'full'
        : reserved(events, historyBytes)
          ? 'reserved'
          : usage >= 0.8
            ? 'review'
            : 'open'
      return {
        historyBytes,
        maxHistoryBytes,
        maxRecords,
        ordinaryBytes,
        ordinaryRecords,
        historyStatus,
        capacityStops,
        authorStops,
      }
    },
  }
}
