// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { resolve } from 'node:path'
import { Network, sync, HistoryConflict } from './network.js'
import { parseJson, maxWireBytes, maxSeriesBytes, maxSeriesRecords } from './codec.js'
import { id, matches } from './fields.js'
import { unpack } from './transfer.js'
import { sourceAddress, sourceStore } from './sources.js'
import { accessStore } from './access-store.js'
import { alertStore } from './alert-store.js'
import { mediaStore, MediaLimit, readUpload } from './media-store.js'
import { relayPages, StoredHistoryError } from './relay-pages.js'
import { pressure, RelayBusy } from './pressure.js'
import {
  HistoryLimit,
  AuthorLimit,
  historyBudget,
  maxSubscribers,
  maxSubmissions,
  relaySettings,
  positiveLimit,
} from './capacity.js'

export async function relay(file, options) {
  const budget = historyBudget(options)
  const db = new DatabaseSync(file)
  db.exec(
    'PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS log(n INTEGER PRIMARY KEY,id TEXT UNIQUE,wire TEXT NOT NULL)',
  )
  const net = new Network()
  let sources, access, media, alerts, pages
  try {
    pages = relayPages(db, net)
    access = accessStore(db, net, options?.accessOrigin)
    sources = sourceStore(db, net)
    for (const row of db.prepare('SELECT n,id,wire FROM log ORDER BY n').iterate()) {
      if (row.n !== net.events.size + 1) throw Error('Missing history position.')
      const e = await net.replay(parseJson(String(row.wire)))
      if (e.id !== row.id || row.n !== net.events.size)
        throw Error('Stored event ID or position mismatch.')
      budget.restore(String(row.wire), e, row.n)
      pages.record(String(row.wire))
      if (access) pages.compact(e, row.n)
    }
    media = mediaStore(db, net, options)
    alerts = alertStore(db, net, access, options)
  } catch (error) {
    media?.close()
    db.close()
    throw error
  }
  const add = db.prepare('INSERT INTO log(n,id,wire) VALUES(?,?,?)')
  const listeners = new Map()
  const buckets = new Map()
  let submitted = 0,
    rejected = 0,
    pulls = 0,
    failedPulls = 0,
    imported = 0,
    peakSubscribers = 0,
    peakInFlight = 0,
    readers = 0,
    bulk = 0,
    peakReaders = 0,
    closed = false,
    draining,
    inFlight = 0,
    seriesInFlight = 0
  const startedAt = Date.now()
  let health
  const usage = () => ({
    records: net.events.size,
    ...budget.stats(net.events.size),
    subscribers: listeners.size,
    inFlight,
    readers,
    contact: access?.contact(),
  })
  try {
    health = pressure(db, file, options, usage, (text) => {
      if (!access) return
      for (const [client, session] of listeners) {
        if (!access.valid(session) || !client.write(': llap-service ' + text + '\n\n')) client.end()
      }
    })
  } catch (error) {
    media?.close()
    alerts?.close()
    db.close()
    throw error
  }
  function stats() {
    return {
      startedAt,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      events: net.events.size,
      ...budget.stats(net.events.size),
      ...pages.stats(),
      ...health.stats(),
      ...media?.stats(),
      ...alerts?.stats(),
      subscribers: listeners.size,
      peakSubscribers,
      maxSubscribers,
      peakInFlight,
      readers,
      peakReaders,
      maxSubmissions,
      submitted,
      rejected,
      pulls,
      failedPulls,
      imported,
      activePulls: flight.size,
      inFlight,
      residentBytes: process.memoryUsage.rss(),
    }
  }
  function notice() {
    health.update()
    for (const [client, session] of listeners)
      if ((access && !access.valid(session)) || !client.write('data: ' + net.events.size + '\n\n'))
        client.end()
  }
  // No queue, disk write, new subscription or presence response. Only an
  // already open stream for the scanned device can receive the hint.
  function scanNotice(session, { slot, nonce, tag }) {
    const from = session.grant ?? session.owner
    for (const [client, target] of listeners) {
      if ((target.grant ?? target.owner) !== slot || target.owner === session.owner) continue
      if (!access.valid(target) || net.blocked(session.owner, target.owner)) continue
      if (!client.write(': llap-scan ' + nonce + ' ' + from + ' ' + tag + '\n\n')) client.end()
    }
  }
  function stream(res, session) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
    res.write('data: ' + net.events.size + '\n\n')
    listeners.set(res, session)
    peakSubscribers = Math.max(peakSubscribers, listeners.size)
    const heartbeat = setInterval(() => {
      if ((access && !access.valid(session)) || !res.write(': keepalive\n\n')) res.end()
    }, 25000)
    res.once('close', () => {
      clearInterval(heartbeat)
      listeners.delete(res)
    })
  }
  function allowed(key, cost = 1) {
    const now = Date.now()
    if (buckets.size >= 4096) {
      for (const [k, b] of buckets) if (b.until <= now) buckets.delete(k)
      if (!buckets.has(key) && buckets.size >= 4096) return false
    }
    let bucket = buckets.get(key)
    if (!bucket || bucket.until <= now) {
      bucket = { until: now + 60000, count: 0 }
      buckets.set(key, bucket)
    }
    bucket.count += cost
    return bucket.count <= 90
  }
  // Count responses until the transport releases them, including a slow
  // reader that has not drained the socket. Keep room for a current view.
  function reserveRead(res, background) {
    if (readers >= 16 || (background && bulk >= health.policy().bulk))
      health.reject('Downloads are busy. Try again shortly.')
    readers++
    if (background) bulk++
    peakReaders = Math.max(peakReaders, readers)
    res.once('close', () => {
      readers--
      if (background) bulk--
    })
  }
  async function browse(params, send, res, session) {
    const raw = params.get('after') ?? '0'
    const after = Number(raw)
    if (
      params.getAll('after').length > 1 ||
      !/^(0|[1-9]\d*)$/.test(raw) ||
      !Number.isSafeInteger(after) ||
      after > net.events.size
    )
      return send(400, { error: 'Invalid position.' })
    const behind = net.events.size - after > 8
    reserveRead(res, behind)
    const { delay, pageBytes } = health.policy()
    if (delay && behind) {
      await wait(delay)
      if (res.destroyed) return
      if (closed) return send(503, { error: 'The service is restarting.' })
      if (access && !access.valid(session)) return send(401, { error: 'Check your relay access.' })
    }
    return send(200, pages.read(after, pageBytes))
  }

  async function handle(req, res) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader(
      'Access-Control-Allow-Headers',
      access ? 'content-type, authorization' : 'content-type',
    )
    res.setHeader('Cache-Control', 'no-store')
    const send = (status, data) => {
      if (status >= 400) rejected++
      if (!req.complete) req.resume()
      if (!res.destroyed)
        res.writeHead(status).end(Buffer.isBuffer(data) ? data : JSON.stringify(data))
    }
    try {
      if (draining || closed) {
        res.setHeader('Connection', 'close')
        return send(503, { error: 'The service is restarting.' })
      }
      const url = new URL(req.url, 'http://localhost')
      const route = req.method + ' ' + url.pathname
      const series = route === 'POST /v1/events' && url.searchParams.get('series') === '1'
      if (route === 'OPTIONS /v1/events') return send(204)
      const handshake =
        access && (route === 'POST /v1/access/session' || route === 'POST /v1/access/challenge')
      const invitation = access && route === 'POST /v1/invitations'
      const support = access && route === 'POST /v1/contact'
      const scan = access && route === 'POST /v1/scans'
      const notification = alerts && route === 'POST /v1/alerts'
      const upload = media && route === 'POST /v1/media'
      const download = media && route === 'POST /v1/media/read'
      let session
      if (access) {
        if (
          req.method === 'OPTIONS' &&
          ([
            '/v1/updates',
            '/v1/access/challenge',
            '/v1/access/session',
            '/v1/invitations',
            '/v1/contact',
            '/v1/scans',
          ].includes(url.pathname) ||
            (alerts && url.pathname === '/v1/alerts') ||
            (media && ['/v1/media', '/v1/media/read'].includes(url.pathname)))
        )
          return send(204)
        if (!handshake) {
          session = access.authorize(req.headers.authorization)
          if (!session) {
            res.setHeader('WWW-Authenticate', 'Bearer')
            return send(401, { error: 'Check your relay access.' })
          }
          res.setHeader('LLAP-Service', health.text)
          res.setHeader('Access-Control-Expose-Headers', 'LLAP-Service')
        }
      }
      if (route === 'GET /v1/events') {
        res.setHeader('LLAP-Series', '1')
        res.setHeader('Access-Control-Expose-Headers', 'LLAP-Series')
        if (access) {
          const records = net.events.size
          const { historyBytes, ordinaryBytes, ordinaryRecords } = budget.stats(records)
          const names = ['LLAP-Space', 'LLAP-Service', 'LLAP-Scans', 'LLAP-Series', 'Retry-After']
          res.setHeader('LLAP-Scans', '1')
          if (media) names.push('LLAP-Media')
          if (alerts) {
            names.push('LLAP-Alerts')
            res.setHeader('LLAP-Alerts', JSON.stringify(alerts.state(session)))
          }
          res.setHeader('Access-Control-Expose-Headers', names.join(', '))
          if (media) res.setHeader('LLAP-Media', JSON.stringify(media.report()))
          res.setHeader(
            'LLAP-Space',
            JSON.stringify({
              bytes: historyBytes,
              byteLimit: ordinaryBytes,
              records,
              recordLimit: ordinaryRecords,
            }),
          )
        }
        return await browse(url.searchParams, send, res, session)
      }
      if (route === 'GET /v1/updates') {
        if (listeners.size >= maxSubscribers)
          return send(503, { error: 'This relay is busy. Try again later.' })
        return stream(res, session)
      }
      if (
        route !== 'POST /v1/events' &&
        !handshake &&
        !invitation &&
        !support &&
        !scan &&
        !upload &&
        !download &&
        !notification
      )
        return send(404, { error: 'Unknown relay operation.' })
      const sender = session?.owner ?? req.socket.remoteAddress
      if (!allowed(sender)) return send(429, { error: 'Take a moment and try again in a minute.' })
      if (
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') ||
        (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')
      )
        return send(415, { error: 'Expected uncompressed JSON.' })
      if (inFlight >= maxSubmissions)
        return send(503, { error: 'This relay is busy. Try again later.' })
      const tooLarge = () => send(413, { error: 'Record too large.' })
      const limit = series
        ? maxSeriesBytes
        : handshake || invitation || download || notification || support || scan
          ? 4096
          : maxWireBytes
      if (Number(req.headers['content-length']) > limit) return tooLarge()
      // Reserve the last four slots for small requests, including safety
      // changes. Never trust an absent length to bound a streaming body.
      const priority = inFlight >= maxSubmissions - 4
      if (series && (priority || seriesInFlight >= 2)) health.reject()
      if (
        priority &&
        (download || upload || invitation || scan || Number(req.headers['content-length']) > 32768)
      )
        health.reject()
      inFlight++
      if (series) seriesInFlight++
      peakInFlight = Math.max(peakInFlight, inFlight)
      try {
        const chunks = []
        let size = 0
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length
          if (size > limit) return tooLarge()
          if (priority && size > 32768) health.reject()
          chunks.push(chunk)
        }
        const body = parseJson(Buffer.concat(chunks, size), limit)
        if (series) {
          if (
            !matches(body, {
              tip: id,
              events: (rows) =>
                Array.isArray(rows) && rows.length >= 2 && rows.length <= maxSeriesRecords,
            })
          )
            return send(400, { error: 'Choose a bounded series of signed events.' })
          if (!allowed(sender, Math.ceil(body.events.length / 4) - 1))
            return send(429, { error: 'Take a moment and try again in a minute.' })
          if (access && !body.events.every((wire) => access.permits(session, wire)))
            return send(403, { error: 'Post from your own active device.' })
          const eventId = await appendSeries(body, session, size)
          return send(200, { id: eventId })
        }
        if (scan) {
          if (!access.valid(session)) return send(403, { error: 'Check your relay access.' })
          if (!matches(body, { slot: id, nonce: id, tag: id }))
            return send(400, { error: 'Invalid scan check.' })
          scanNotice(session, body)
          return send(204)
        }
        if (support) {
          try {
            const changed = access.help(session, body, health.acknowledge)
            health.update()
            res.setHeader('LLAP-Service', health.text)
            return send(200, changed)
          } catch {
            return send(403, { error: 'Check your organizer access.' })
          }
        }
        if (notification) {
          try {
            return send(200, alerts.edit(session, body))
          } catch {
            return send(403, { error: 'Check your chat and alert settings.' })
          }
        }
        if (handshake || invitation) {
          if (invitation) health.invite()
          try {
            const data = invitation
              ? access.invite(session, body)
              : route === 'POST /v1/access/challenge'
                ? access.challenge(body)
                : await access.login(body, () => {
                    if (health.policy().safety)
                      health.reject(
                        'New signups are paused. Keep your invitation and ask the organizer.',
                      )
                  })
            return send(200, data)
          } catch (error) {
            if (error instanceof RelayBusy) throw error
            return send(403, { error: 'Check your relay access.' })
          }
        }
        if (download) {
          if (!access.valid(session)) return send(403, { error: 'Check your relay access.' })
          reserveRead(res, true)
          const file = media.read(session.owner, body)
          if (!file) return send(404, { error: 'This file is unavailable.' })
          return send(200, file)
        }
        const { event, bytes } = upload ? readUpload(body, media.days) : { event: body }
        if (access && !access.permits(session, event))
          return send(403, { error: 'Post from your own active device.' })
        const eventId = await append(event, true, session, bytes)
        submitted++
        return send(200, { id: eventId })
      } finally {
        inFlight--
        if (series) seriesInFlight--
      }
    } catch (err) {
      if (res.headersSent) return res.end()
      if (err instanceof RelayBusy) {
        res.setHeader('Retry-After', req.method === 'GET' ? '1' : '15')
        return send(503, { code: 'relay-busy', error: err.message })
      }
      if (err instanceof AuthorLimit)
        return send(403, { code: 'author-capacity', error: err.message })
      if (err instanceof HistoryLimit)
        return send(503, { code: 'history-capacity', error: err.message })
      if (err instanceof MediaLimit)
        return send(503, { code: 'media-capacity', error: err.message })
      if (err instanceof StoredHistoryError) return send(503, { error: err.message })
      if (err instanceof StorageError) health.failedWrite()
      const status = err instanceof StorageError ? 503 : err instanceof HistoryConflict ? 409 : 400
      return send(status, {
        error:
          err instanceof SyntaxError
            ? 'Invalid JSON.'
            : err?.constructor === Error || status !== 400
              ? err.message
              : 'Invalid event.',
      })
    }
  }
  const app = createServer({ requestTimeout: 30000, headersTimeout: 12000 }, handle)
  app.maxConnections = 320
  class StorageError extends Error {}
  const linked = (author) => (net.edges.get(author)?.size ?? 0) > 0
  // One publication from one existing signing stream. Stage against the
  // reader's verified prefix. Nothing is durable until the entire set has
  // passed the ordinary fresh-write checks and the SQLite transaction.
  async function appendSeries({ tip, events }, session, bytes) {
    const check = () => {
      if (net.tip !== tip)
        throw new HistoryConflict('The network changed. Review this change again.')
      if (access && !access.permits(session, events[0])) throw Error('Check your relay access.')
      health.write({ type: 'app' }, bytes, false)
    }
    check()
    const first = events[0]
    if (!net.people.has(first?.author)) throw Error('Choose an existing profile.')
    const staged = net.copy()
    const records = []
    for (const wire of events) {
      if (
        wire?.author !== first.author ||
        wire.grant !== first.grant ||
        !['app', 'post', 'remove', 'profile'].includes(wire.body?.type) ||
        Buffer.byteLength(JSON.stringify(wire)) > maxWireBytes
      )
        throw Error('Choose a single device and supported record types.')
      const size = staged.events.size
      const event = await staged.ingest(wire, true)
      if (size === staged.events.size)
        throw new HistoryConflict('This change was already received.')
      records.push(event)
    }
    check()
    try {
      commitBatch(staged, records, null, true)
    } catch (error) {
      if (error instanceof HistoryLimit) throw error
      throw new StorageError('Your changes could not be confirmed. Check for updates.')
    }
    return records.at(-1).id
  }
  async function append(input, fresh, session, bytes) {
    let inserted = 0
    const event = await net.ingest(input, fresh, (e) => {
      if (access && !access.permits(session, e)) throw Error('Relay access changed while saving.')
      const change = budget.prepare(net.events.size, [e], linked)
      health.write(e.body, Buffer.byteLength(change.rows[0]), !!bytes)
      try {
        // The row number is part of the write condition. A second process
        // using a stale in-memory graph cannot append over an unseen update.
        const storeEvent = () => {
          const result = add.run(net.events.size + 1, e.id, change.rows[0])
          if (result.changes !== 1) throw Error('No record stored.')
        }
        if (bytes) media.save(e, bytes, storeEvent)
        else storeEvent()
        change.commit()
        inserted = pages.record(change.rows[0])
      } catch (error) {
        if (error instanceof MediaLimit) throw error
        throw new StorageError('Your change could not be saved. Retry after checking the relay.')
      }
    })
    if (!inserted && bytes && (!access.permits(session, event) || !media.matches(event, bytes)))
      throw new HistoryConflict('This record already exists without a matching current file.')
    if (inserted) {
      health.saved()
      if (access) pages.compact(event, inserted)
      alerts?.onEvent(event)
      notice()
    }
    return event.id
  }
  // Configured peers only. Never follow arbitrary URLs supplied by an event.
  const peers = new Map()
  const flight = new Map()
  async function pull(address) {
    if (access) throw Error('Invitation-only relays do not repeat other services.')
    if (health.policy().light && health.status.reason !== 'history')
      health.reject('Repeating will resume when the relay recovers.')
    const base = sourceAddress(address)
    if (flight.has(base)) return flight.get(base)
    const job = readPeer(base)
    flight.set(base, job)
    try {
      await job
      pulls++
    } catch (error) {
      failedPulls++
      throw error
    } finally {
      flight.delete(base)
    }
  }
  async function readPeer(base) {
    const peer = peers.get(base) ?? (await sources.restore(base))
    const batch = []
    const source = peer.view.copy()
    await sync(source, base, peer.view.events.size, (w) => batch.push(w))
    if (!batch.length) {
      remember(base, peer)
      return
    }
    const original = net.tip
    const staged = net.copy()
    const records = []
    const ids = []
    for (const w of batch) {
      const prior = staged.events.size
      const e = await staged.replay(w)
      ids.push(e.id)
      if (staged.events.size > prior) records.push(e)
    }
    if (original !== net.tip)
      throw new HistoryConflict('Local log advanced while syncing. Retry the transfer.')
    commitBatch(staged, records, () => {
      // Remember duplicates too. A different repeater may have supplied
      // them first, but they still occupy a position in this source.
      sources.advance(peer, source, ids)
    })
    remember(base, { key: peer.key, view: source })
  }
  // An operator may initialize a new offline log from a complete signed
  // transfer. No HTTP endpoint accepts this operation or chooses the pin.
  async function initialize(raw, settings) {
    if (!matches(settings, { root: id, tip: id }))
      throw Error('Supply the exact profile and checkpoint for this new relay.')
    const { root, tip } = settings
    function ready() {
      if (app.listening || net.events.size || flight.size)
        throw Error('Initialize an empty relay before serving or pulling updates.')
    }
    ready()
    const { net: staged, sender } = await unpack(raw)
    if (sender !== root || staged.tip !== tip)
      throw Error('The profile or checkpoint does not match the file selected for publication.')
    ready()
    commitBatch(staged, [...staged.events.values()])
  }
  function commitBatch(staged, records, checkpoint, publication = false) {
    const change = budget.prepare(net.events.size, records, publication ? linked : undefined)
    db.exec('BEGIN IMMEDIATE')
    try {
      let position = net.events.size
      for (const [i, e] of records.entries()) {
        if (add.run(++position, e.id, change.rows[i]).changes !== 1)
          throw new Error('Could not save a peer record.')
      }
      checkpoint?.()
      db.exec('COMMIT')
      change.commit()
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
    if (records.length) {
      net.replace(staged)
      for (const [i, row] of change.rows.entries()) {
        const n = pages.record(row)
        if (access) pages.compact(records[i], n)
      }
      if (publication) {
        submitted += records.length
        health.saved()
      } else imported += records.length
      notice()
    }
  }
  function remember(base, peer) {
    peers.delete(base)
    if (peers.size >= 8) peers.delete(peers.keys().next().value)
    peers.set(base, peer)
  }
  function close() {
    if (closed) return
    closed = true
    health.close()
    for (const res of listeners.keys()) res.end()
    media?.close()
    alerts?.close()
    db.close()
  }
  // Finish count streams so intermediaries deliver an EOF. Destroying
  // their sockets first can strand a reader behind a buffering proxy.
  // Give pending receipts a short chance to finish before closing SQLite.
  function shutdown() {
    if (draining) return draining
    if (!app.listening) {
      close()
      return Promise.resolve()
    }
    draining = new Promise((resolve) => {
      const deadline = setTimeout(() => app.closeAllConnections(), 3000)
      deadline.unref()
      app.close(() => {
        clearTimeout(deadline)
        close()
        resolve()
      })
      for (const res of listeners.keys()) res.end()
    })
    return draining
  }
  return {
    app,
    handle,
    stats,
    checkResources: health.check,
    access,
    net,
    pull,
    initialize,
    close,
    shutdown,
  }
}

export function reportCapacity(instance, seconds, log = console.log) {
  if (seconds === undefined) return
  const period = positiveLimit(Number(seconds), 'REPORT_SECONDS')
  if (period > 86400) throw Error('Set REPORT_SECONDS to at most 86400.')
  const report = () => log(JSON.stringify({ type: 'llap.relay.v1', ...instance.stats() }))
  report()
  const timer = setInterval(report, period * 1000)
  timer.unref()
  return () => clearInterval(timer)
}

if (import.meta.main) {
  mkdirSync('data', { recursive: true })
  if (process.env.ACCESS_ORIGIN !== undefined && process.env.PEERS)
    throw Error('Choose either ACCESS_ORIGIN or PEERS.')

  const instance = await relay(process.env.DB ?? resolve('data/relay.sqlite'), {
    ...relaySettings(process.env),
    accessOrigin: process.env.ACCESS_ORIGIN,
  })
  reportCapacity(instance, process.env.REPORT_SECONDS)
  const port = Number(process.env.PORT ?? 3020),
    host = process.env.HOST ?? '127.0.0.1'
  instance.app.listen(port, host, () =>
    console.log('🖖 relay listening at http://' + host + ':' + port),
  )
  const peers = process.env.PEERS?.split(',').filter(Boolean) ?? []
  async function repeat() {
    for (const base of peers)
      try {
        await instance.pull(base)
      } catch (err) {
        console.error('Peer sync paused for source', peers.indexOf(base) + 1)
      }
    setTimeout(repeat, 15000).unref()
  }
  if (peers.length) void repeat()
}
