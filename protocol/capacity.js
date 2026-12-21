// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Relay-local limits. They are not signed, exchanged or a part of link state.
import { maxBatch } from './codec.js'
import { wireOf } from './network.js'

export class HistoryLimit extends Error {}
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

export function historyBudget({ maxRecords = maxBatch, maxHistoryBytes = 20 * 1024 * 1024 } = {}) {
  positiveLimit(maxRecords, 'maxRecords')
  positiveLimit(maxHistoryBytes, 'maxHistoryBytes')
  const ordinaryRecords = maxRecords - Math.floor(maxRecords / 20)
  const ordinaryBytes = maxHistoryBytes - Math.floor(maxHistoryBytes / 20)
  let historyBytes = 0,
    capacityStops = 0
  const full = (n, bytes) => n >= maxRecords || bytes >= maxHistoryBytes
  const reserved = (n, bytes) => n >= ordinaryRecords || bytes >= ordinaryBytes
  function reject(reason) {
    capacityStops++
    throw new HistoryLimit(reason)
  }
  return {
    // Startup must preserve every stored record, even after lowering a limit.
    restore(wire) {
      historyBytes += Buffer.byteLength(wire)
    },
    // No awaits between prepare and commit. A failed transaction consumes no
    // space and cannot advance a peer checkpoint. Count UTF-8 bytes on disk.
    prepare(count, additions) {
      let bytes = historyBytes
      const rows = []
      for (const event of additions) {
        const wire = JSON.stringify(wireOf(event))
        bytes += Buffer.byteLength(wire)
        count++
        if (count > maxRecords || bytes > maxHistoryBytes)
          reject('This relay has reached its history limit. Contact the operator before retrying.')
        if (!safety(event.body) && (count > ordinaryRecords || bytes > ordinaryBytes))
          reject(
            'The relay is saving its remaining space for unlinking, device revocation and removals. Contact the operator.',
          )
        rows.push(wire)
      }
      return {
        rows,
        commit() {
          historyBytes = bytes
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
      }
    },
  }
}
