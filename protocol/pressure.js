// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { statfsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import { getHeapStatistics } from 'node:v8'
import { maxSubscribers, maxSubmissions, positiveLimit, safety } from './capacity.js'

// A local policy, never a reason to skip validation or weaken access checks.
const MiB = 1024 * 1024
const period = 5000
const day = 86_400_000
const levels = ['normal', 'busy', 'light', 'chat', 'safety']
const rank = (n, thresholds) => thresholds.filter((t) => n >= t).length
const low = (bytes, thresholds) => thresholds.filter((t) => bytes <= t * MiB).length

// Use available memory, including process limits where supported, instead
// of treating a healthy filesystem cache as pressure. No client receives
// raw hardware figures, filesystem paths or an inventory of subscribers.
function sampler(file, memoryMiB) {
  let previous = performance.now(),
    usage = process.cpuUsage()
  return () => {
    const now = performance.now()
    const elapsed = Math.max(1, now - previous)
    const cpu = process.cpuUsage()
    const fraction = (cpu.user + cpu.system - usage.user - usage.system) / (elapsed * 1000)
    const lag = Math.max(0, elapsed - period)
    previous = now
    usage = cpu
    let disk
    if (file !== ':memory:' && file !== '') {
      try {
        const { bavail, bsize } = statfsSync(dirname(file))
        disk = bavail * bsize
      } catch {
        // A failed probe does not by itself mean that the disk is full.
      }
    }
    const heap = getHeapStatistics()
    const memory = process.availableMemory()
    return {
      disk,
      memory,
      heap: heap.used_heap_size / heap.heap_size_limit,
      load: memoryMiB ? process.memoryUsage.rss() / (memoryMiB * MiB) : 0,
      cpu: elapsed >= 1000 ? fraction : 0,
      lag,
    }
  }
}

function severity({ disk, memory, heap, load, cpu, lag }, traffic) {
  const readings = [
    [low(disk, [512, 256, 64, 16]), 'disk'],
    [
      Math.max(low(memory, [96, 64, 32]), rank(heap, [0.7, 0.82, 0.9]), rank(load, [0.8, 0.9, 1])),
      'memory',
    ],
    [Math.max(rank(lag, [120, 400, 1500]), rank(cpu, [0.65, 0.85, 0.98])), 'slow'],
    [
      rank(
        Math.max(
          traffic.subscribers / maxSubscribers,
          traffic.inFlight / maxSubmissions,
          traffic.readers / 16,
        ),
        [0.65, 0.8, 0.95],
      ),
      'traffic',
    ],
  ]
  return readings.reduce((a, b) => (a[0] >= b[0] ? a : b), [0, null])
}

// One sample per UTC day, based exclusively on local observations.
// A signer can backdate a statement. Its date must not affect a forecast.
function trend(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS relay_usage(day INTEGER PRIMARY KEY, observed INTEGER NOT NULL, records INTEGER NOT NULL, bytes INTEGER NOT NULL)',
  )
  const add = db.prepare('INSERT OR IGNORE INTO relay_usage VALUES(?,?,?,?)')
  const trim = db.prepare('DELETE FROM relay_usage WHERE day<? OR day>?')
  const first = db.prepare(
    'SELECT * FROM relay_usage WHERE day BETWEEN ? AND ? ORDER BY day LIMIT 1',
  )
  let saved, start
  return (time, { records, historyBytes, ordinaryRecords, ordinaryBytes }) => {
    const today = Math.floor(time / day)
    if (saved !== today) {
      const row = first.get(today - 14, today)
      // A second service using the same log is unsupported. Never replace
      // an earlier observation with a shorter history after a restore.
      add.run(today, time, records, historyBytes)
      trim.run(today - 14, today)
      saved = today
      start = row
    }
    if (!start || time - start.observed < 3 * day) return null
    const days = (value, limit, old) =>
      value > old
        ? Math.ceil(((limit - value) * ((time - start.observed) / day)) / (value - old))
        : Infinity
    const left = Math.min(
      days(records, ordinaryRecords, start.records),
      days(historyBytes, ordinaryBytes, start.bytes),
    )
    return left <= 30 ? Math.max(0, left) : null
  }
}

export class RelayBusy extends Error {
  constructor(message = 'This service is busy. Keep your draft and try again shortly.') {
    super(message)
  }
}

export function pressure(db, file, options, usage, broadcast) {
  const { memoryMiB, sampleResources, now = Date.now } = options ?? {}
  if (memoryMiB !== undefined) positiveLimit(memoryMiB, 'MEMORY_MIB')
  const sample = sampleResources ?? sampler(file, memoryMiB)
  const forecast = trend(db)
  let level = 0,
    reason = null,
    worse = 0,
    better = 0,
    recovering = false
  let since = null,
    state,
    serialized,
    timer,
    days = null
  let changes = 0,
    denied = 0,
    probeErrors = 0,
    lastDisk,
    lastMemory,
    lastLag,
    seenUntil = 0,
    failures = 0,
    retryAt = 0,
    writeErrors = 0
  function update(info = usage()) {
    let effective = level,
      cause = reason
    const fraction = Math.max(
      info.records / info.ordinaryRecords,
      info.historyBytes / info.ordinaryBytes,
    )
    const history = fraction >= 1 ? 4 : fraction >= 0.95 ? 2 : fraction >= 0.9 ? 1 : 0
    if (history && history >= effective) {
      effective = history
      cause = 'history'
    }
    if (failures && effective < (retryAt > now() ? 4 : 1)) {
      effective = retryAt > now() ? 4 : 1
      cause = 'storage'
    }
    if (effective === 0) since = null
    else since ??= now()
    const next = {
      v: 1,
      level: levels[effective],
      reason: cause,
      lasting: since !== null && now() - since >= 120000,
      recovering: recovering && cause !== 'history' && cause !== 'storage',
      days,
      contact: info.contact ?? null,
    }
    // Acknowledgments last at most two hours and do not transfer to a
    // different contact, a new cause, a more severe issue or another boot.
    if (next.contact && (effective || days !== null || fraction >= 0.8)) {
      const same =
        state?.incident &&
        state.contact === next.contact &&
        state.reason === cause &&
        levels.indexOf(state.level) >= effective
      if (!same) seenUntil = 0
      next.incident = same ? state.incident : randomBytes(8).toString('hex')
      next.seen = seenUntil > now()
    }
    const text = JSON.stringify(next)
    if (text === serialized) return
    const notify = !!state
    state = Object.freeze(next)
    serialized = text
    if (notify) {
      changes++
      broadcast(text)
    }
  }
  function check() {
    const info = usage()
    const sampleNow = sample()
    lastDisk = sampleNow.disk
    lastMemory = sampleNow.memory
    lastLag = Math.round(sampleNow.lag ?? 0)
    const [target, cause] = severity(sampleNow, info)
    // One isolated CPU spike should not change the UI. Low disk and
    // critical RAM are acted on immediately. Relax one step at a time.
    worse = target > level ? worse + 1 : 0
    better = target < level ? better + 1 : 0
    recovering = better > 0
    if (target > level && (worse >= 2 || cause === 'disk' || (cause === 'memory' && target >= 3))) {
      level = target
      reason = cause
      worse = 0
    } else if (target === level) reason = cause
    else if (better >= 6) {
      level--
      if (level === target) {
        reason = cause
        recovering = false
      }
      better = 0
    }
    if (level < 3) {
      try {
        days = forecast(now(), info)
      } catch {
        probeErrors++
      }
    }
    update(info)
  }
  function tick() {
    try {
      check()
    } catch {
      probeErrors++
    }
  }
  check()
  timer = setInterval(tick, period)
  timer.unref()
  function reject(message) {
    denied++
    throw new RelayBusy(message)
  }
  function policy() {
    const active = levels.indexOf(state.level)
    return {
      delay: [0, 40, 100, 200, 250][active],
      pageBytes: [256, 128, 96, 64, 64][active] * 1024,
      bulk: [12, 8, 6, 4, 3][active],
      light: active >= 2,
      chat: active >= 3,
      safety: active >= 4,
    }
  }
  return {
    get status() {
      return state
    },
    get text() {
      return serialized
    },
    policy,
    check,
    update,
    reject,
    failedWrite() {
      writeErrors++
      if (++failures >= 3) retryAt = now() + 30000
      update()
    },
    saved() {
      failures = 0
      retryAt = 0
    },
    acknowledge(incident) {
      update()
      if (!state.incident || state.incident !== incident) throw Error('Service status changed.')
      seenUntil = now() + 2 * 3600000
      update()
      return { seen: true }
    },
    invite() {
      if (policy().light)
        reject('New invitations are paused. Check the service status before trying again.')
    },
    write(body, bytes, upload) {
      if (safety(body)) return
      const p = policy()
      if (p.safety)
        reject('Only safety changes are available. Keep your draft and contact the organizer.')
      if (p.light && (upload || (body.type === 'post' && body.image) || bytes > 32768))
        reject('Files and large changes are paused. Try a short text instead.')
      if (p.chat && !['mail', 'dm', 'profile', 'meet', 'report'].includes(body.type))
        reject(
          'This service is prioritizing messages and safety changes. Keep your draft for later.',
        )
    },
    stats: () => ({
      serviceLevel: state.level,
      serviceReason: state.reason,
      serviceRecovering: state.recovering,
      serviceChanges: changes,
      writeErrors,
      pressureStops: denied,
      historyDays: days,
      resourceProbeErrors: probeErrors,
      availableDiskBytes: lastDisk,
      availableMemoryBytes: lastMemory,
      eventLoopLagMs: lastLag,
    }),
    close: () => clearInterval(timer),
  }
}
