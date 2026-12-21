// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Local repeater state. Keep one ordered list of references per configured
// source. A record may be at different positions in several of these lists.
import { Network, HistoryConflict, wireOf } from './network.js'
import { encode, hash } from './events.js'

export function sourceAddress(value) {
  const u = new URL(value)
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || u.search || u.hash)
    throw Error('Configure a relay base address without credentials, query or fragment.')
  if (u.href.endsWith('?') || u.href.endsWith('#')) throw Error('Use a plain relay address.')
  return u.href.replace(/\/$/, '')
}

export function sourceStore(db, net) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sources(
      source TEXT PRIMARY KEY,
      position INTEGER NOT NULL CHECK(position>0),
      tip TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS source_events(
      source TEXT NOT NULL REFERENCES sources(source),
      n INTEGER NOT NULL CHECK(n>0),
      event TEXT NOT NULL REFERENCES log(id),
      PRIMARY KEY (source,n),
      UNIQUE(source,event)
    ) WITHOUT ROWID;
  `)
  const marker = db.prepare('SELECT position,tip FROM sources WHERE source=?')
  const sequence = db.prepare('SELECT n,event FROM source_events WHERE source=? ORDER BY n')
  const mark = db.prepare(`
    INSERT INTO sources(source,position,tip) VALUES(?,?,?)
    ON CONFLICT(source) DO UPDATE SET position=excluded.position,tip=excluded.tip
  `)
  const add = db.prepare('INSERT INTO source_events(source,n,event) VALUES(?,?,?)')
  function changed() {
    return new HistoryConflict(
      'Stored source checkpoint is inconsistent. Check the repeater database.',
    )
  }
  async function restore(base) {
    const key = encode(await hash('llap.source.v1\n' + base))
    const prior = marker.get(key)
    const rows = sequence.all(key)
    if ((prior?.position ?? 0) !== rows.length) throw changed()
    const view = new Network()
    // Only reopen signatures from the already verified local log. Recheck
    // dependencies, authorization and hashes in this source's exact order.
    for (const row of rows) {
      const e = net.events.get(row.event)
      if (!e || row.n !== view.events.size + 1) throw changed()
      await view.replay(wireOf(e))
    }
    if ((prior?.tip ?? null) !== view.tip) throw changed()
    return { key, view }
  }
  function advance(peer, view, ids) {
    if (!db.isTransaction) throw Error('A source checkpoint needs a transaction.')
    const { key } = peer
    const current = marker.get(key)
    let n = peer.view.events.size
    if (
      (current?.position ?? 0) !== n ||
      (current?.tip ?? null) !== peer.view.tip ||
      n + ids.length !== view.events.size ||
      !ids.length
    )
      throw changed()
    if (mark.run(key, view.events.size, view.tip).changes !== 1) throw changed()
    for (const id of ids) if (add.run(key, ++n, id).changes !== 1) throw changed()
  }
  return { restore, advance }
}
