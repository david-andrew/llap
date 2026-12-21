import express from 'express'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { Network, wireOf, sync } from './network.ts'
import { codeFor, verify, type Wire } from './events.ts'

export async function relay(file: string, dev = false) {
  const db = new DatabaseSync(file)
  db.exec(
    'PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS log(n INTEGER PRIMARY KEY,id TEXT UNIQUE,wire TEXT NOT NULL)',
  )
  const net = new Network()
  for (const row of db.prepare('SELECT wire FROM log ORDER BY n').iterate())
    await net.ingest(JSON.parse(String(row.wire)))
  const add = db.prepare('INSERT INTO log(id,wire) VALUES(?,?)')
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
    const after = Number(req.query.after ?? 0)
    if (!Number.isSafeInteger(after) || after < 0 || after > net.events.size)
      return res.status(400).json({ error: 'Invalid position.' })
    const events = []
    let size = 0
    for (const row of page.iterate(after)) {
      const data = String(row.wire)
      size += data.length
      if (size > 1_500_000) break
      events.push(JSON.parse(data))
    }
    const next = after + events.length
    res.json({ events, next, more: net.events.size > next })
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
  let failed = false
  async function append(input: unknown, fresh: boolean) {
    const e = await verify(input)
    const code = e.body.type === 'profile' ? await codeFor(e.author) : ''
    if (failed) throw Error('Storage offline. Restart this relay.')
    if (!net.events.has(e.id)) {
      net.apply(e, code, fresh)
      try {
        add.run(e.id, JSON.stringify(wireOf(e)))
      } catch (err) {
        failed = true
        throw err
      }
      for (const res of listeners) res.write('data: ' + net.events.size + '\n\n')
    }
    return e.id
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
    express.json({ limit: '500kb' }),
    async (req, res) => {
      try {
        res.json({ id: await append(req.body, true) })
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid event.' })
      }
    },
  )
  app.use('/v1', (_req, res) => res.sendStatus(404))
  app.use('/protocol', express.static(resolve(import.meta.dirname, '../../docs')))
  // Configured peers only. Never follow arbitrary URLs supplied by an event.
  const peers = new Map<string, { cursor: number; view: Network }>()
  async function pull(base: string) {
    const peer = peers.get(base) ?? { cursor: 0, view: new Network() }
    const batch: Wire[] = []
    const cursor = await sync(peer.view, base, peer.cursor, (w) => batch.push(w))
    for (const w of batch) await append(w, false)
    peers.set(base, { cursor, view: peer.view })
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
