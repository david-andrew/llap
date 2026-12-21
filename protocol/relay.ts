import express from 'express'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { Network, wireOf, sync, HistoryConflict } from './network.ts'
import { type Wire } from './events.ts'
import { parseJson, maxWireBytes } from './codec.ts'

export async function relay(file: string, dev = false) {
  const db = new DatabaseSync(file)
  db.exec(
    'PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS log(n INTEGER PRIMARY KEY,id TEXT UNIQUE,wire TEXT NOT NULL)',
  )
  const net = new Network()
  try {
    for (const row of db.prepare('SELECT n,id,wire FROM log ORDER BY n').iterate()) {
      if (row.n !== net.events.size + 1) throw Error('Missing history position.')
      const e = await net.replay(parseJson(String(row.wire)))
      if (e.id !== row.id || row.n !== net.events.size)
        throw Error('Stored event ID or position mismatch.')
    }
  } catch (error) {
    db.close()
    throw error
  }
  const add = db.prepare('INSERT INTO log(n,id,wire) VALUES(?,?,?)')
  const page = db.prepare('SELECT wire FROM log WHERE n>? ORDER BY n LIMIT 100')
  const app = express()
  app.disable('x-powered-by')
  const listeners = new Set<express.Response>()
  app.use((req, res, next) => {
    res
      .set('X-Content-Type-Options', 'nosniff')
      .set('Referrer-Policy', 'no-referrer')
      .set('X-Frame-Options', 'DENY')
    if (!dev)
      res.set(
        'Content-Security-Policy',
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      )
    next()
  })
  app.use('/v1', (_req, res, next) => {
    res
      .set('Access-Control-Allow-Origin', '*')
      .set('Cache-Control', 'no-store')
      .set('Access-Control-Allow-Headers', 'content-type')
    next()
  })
  app.get('/v1/events', (req, res) => {
    const raw = req.query.after ?? '0'
    if (typeof raw !== 'string' || !/^([1-9]\d*|0)$/.test(raw))
      return res.status(400).json({ error: 'Invalid position.' })
    const after = Number(raw)
    if (!Number.isSafeInteger(after) || after < 0 || after > net.events.size)
      return res.status(400).json({ error: 'Invalid position.' })
    const events = []
    let size = 0
    for (const row of page.iterate(after)) {
      const data = String(row.wire)
      size += Buffer.byteLength(data)
      if (size > 1_500_000) break
      events.push(JSON.parse(data))
    }
    const next = after + events.length
    res.json({
      events,
      next,
      more: net.events.size > next,
      previous: net.checkpoints[after - 1] ?? null,
      tip: net.checkpoints[next - 1] ?? null,
    })
  })
  app.get('/v1/updates', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
    res.write('data: ' + net.events.size + '\n\n')
    listeners.add(res)
    const ping = setInterval(() => res.write(': keepalive\n\n'), 25000)
    req.on('close', () => {
      clearInterval(ping)
      listeners.delete(res)
    })
  })
  class StorageError extends Error {}
  async function append(input: unknown, fresh: boolean) {
    let inserted = false
    const event = await net.ingest(input, fresh, (e) => {
      try {
        // The row number is part of the write condition. A second process
        // using a stale in-memory graph cannot append over an unseen update.
        const result = add.run(net.events.size + 1, e.id, JSON.stringify(wireOf(e)))
        if (result.changes !== 1) throw Error('No record stored.')
        inserted = true
      } catch {
        throw new StorageError('Your change could not be saved. Retry after checking the relay.')
      }
    })
    if (inserted) for (const res of listeners) res.write('data: ' + net.events.size + '\n\n')
    return event.id
  }
  const buckets = new Map<string, { until: number; count: number }>()
  app.post(
    '/v1/events',
    (req, res, next) => {
      const key = req.ip ?? ''
      const now = Date.now()
      for (const [k, b] of buckets) if (b.until < now) buckets.delete(k)
      const bucket = buckets.get(key) ?? { until: now + 60000, count: 0 }
      buckets.set(key, bucket)
      if (++bucket.count > 90)
        return res.status(429).json({ error: 'Take a moment and try again in a minute.' })
      next()
    },
    express.raw({ type: 'application/json', limit: maxWireBytes, inflate: false }),
    async (req, res) => {
      try {
        if (!Buffer.isBuffer(req.body)) return res.status(415).json({ error: 'Expected JSON.' })
        res.json({ id: await append(parseJson(req.body), true) })
      } catch (err) {
        const status =
          err instanceof StorageError ? 503 : err instanceof HistoryConflict ? 409 : 400
        res.status(status).json({
          error:
            err instanceof SyntaxError
              ? 'Invalid JSON.'
              : err instanceof Error
                ? err.message
                : 'Invalid event.',
        })
      }
    },
  )
  app.use(
    '/v1',
    (
      err: { status?: number },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      const status = [400, 413, 415].includes(err.status ?? 0) ? err.status! : 500
      res.status(status).json({
        error: status === 413 ? 'Record too large.' : 'Relay could not process the request.',
      })
    },
  )
  app.use('/v1', (_req, res) => res.sendStatus(404))
  app.use('/protocol', express.static(resolve(import.meta.dirname, '../../docs')))
  // Configured peers only. Never follow arbitrary URLs supplied by an event.
  const peers = new Map<string, { cursor: number; view: Network }>()
  async function pull(base: string) {
    const peer = peers.get(base) ?? { cursor: 0, view: new Network() }
    const batch: Wire[] = []
    const source = peer.view.copy()
    const cursor = await sync(source, base, peer.cursor, (w) => batch.push(w))
    const original = net.tip
    const staged = net.copy()
    const records = []
    for (const w of batch) {
      const prior = staged.events.size
      const e = await staged.replay(w)
      if (staged.events.size > prior) records.push(e)
    }
    if (records.length) {
      if (original !== net.tip)
        throw new HistoryConflict('Local log advanced while syncing. Retry the transfer.')
      db.exec('BEGIN IMMEDIATE')
      try {
        let position = net.events.size
        for (const e of records) {
          if (add.run(++position, e.id, JSON.stringify(wireOf(e))).changes !== 1)
            throw new Error('Could not save a peer record.')
        }
        db.exec('COMMIT')
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
      net.replace(staged)
      for (const res of listeners) res.write('data: ' + net.events.size + '\n\n')
    }
    peers.set(base, { cursor, view: source })
  }
  return {
    app,
    net,
    pull,
    close: () => {
      for (const res of listeners) res.end()
      db.close()
    },
  }
}

if (import.meta.main) {
  mkdirSync('data', { recursive: true })

  const instance = await relay(process.env.DB ?? resolve('data/relay.sqlite'))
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
        console.error('Peer sync paused for', base, err)
      }
    setTimeout(repeat, 15000).unref()
  }
  if (peers.length) void repeat()
}
