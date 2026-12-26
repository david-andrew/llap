// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { canon, hash, encode, codeFor, sign, verify } from './events.js'
import { paths, gateways, invalidate } from './routes.js'
import { windowMs, addConfirmation, confirmations, inWindow } from './links.js'
import { validateMail } from './mail.js'
import {
  currentDevice,
  deviceAllowed,
  DeviceInactive,
  DeviceConflict,
  checkDevice,
  checkControl,
  applyControl,
  updateDevice,
  retire,
} from './devices.js'
export { sync } from './history.js'
export class HistoryConflict extends Error {}
// A valid statement may have lost its context before two replicas met.
class Superseded extends Error {}

export { windowMs }
// Only the exact immutable object returned by verify can take this path.
// There is no wire flag or ID that confers this status. Copies read back
// from storage (including lazy relay rows) pass through verification again.
const verified = new WeakSet()
const pair = (a, b) => a + '/' + b
export class Network {
  // One digest per verified log prefix. Local order is meaningful only for this replica.
  checkpoints = []
  get tip() {
    return this.checkpoints.at(-1) ?? null
  }
  events = new Map()
  archived = new Set()
  withdrawn = new Set()
  forks = new Map();
  *activeEvents() {
    for (const e of this.events.values())
      if (!this.archived.has(e.id) && !this.withdrawn.has(e.id) && !this.forks.has(e.author))
        yield e
  }
  heads = new Map()
  devices = new Map()
  choices = new Map()
  people = new Map()
  edges = new Map()
  renewed = new Set()
  checked = new Map()
  meets = new Map()
  confirmations = new Map()
  cuts = new Map()
  blocks = new Set()
  reports = new Map()
  votes = new Map()
  removed = new Set()
  messages = new Set()
  envelopes = new Map()
  copy() {
    const next = new Network()
    next.checkpoints = [...this.checkpoints]
    next.events = new Map(this.events)
    next.archived = new Set(this.archived)
    next.withdrawn = new Set(this.withdrawn)
    next.forks = new Map(this.forks)
    next.confirmations = new Map(this.confirmations)
    next.heads = new Map(this.heads)
    next.devices = new Map(this.devices)
    next.choices = new Map(this.choices)
    next.people = new Map(this.people)
    next.edges = new Map([...this.edges].map(([id, adj]) => [id, new Set(adj)]))
    next.renewed = new Set(this.renewed)
    next.checked = new Map(this.checked)
    next.meets = new Map(this.meets)
    next.cuts = new Map(this.cuts)
    next.blocks = new Set(this.blocks)
    next.reports = new Map(this.reports)
    next.votes = new Map(this.votes)
    next.removed = new Set(this.removed)
    next.messages = new Set(this.messages)
    next.envelopes = new Map(this.envelopes)
    return next
  }
  replace(next) {
    if (
      next.events.size < this.events.size ||
      (next.checkpoints[this.events.size - 1] ?? null) !== this.tip
    )
      throw new HistoryConflict('Refusing to replace an existing history.')
    invalidate(this)
    Object.assign(this, next)
  }
  epoch(a, b) {
    return [this.cuts.get(pair(a, b)), this.cuts.get(pair(b, a))].filter((s) => !!s).sort()
  }
  blocked(a, b) {
    return (
      this.forks.has(a) ||
      this.forks.has(b) ||
      this.blocks.has(pair(a, b)) ||
      this.blocks.has(pair(b, a))
    )
  }
  pending(a, b) {
    const meet = this.meets.get(pair(a, b))
    return !this.blocked(a, b) && inWindow(meet, Date.now())
  }
  // Paths exclude people blocked by or blocking the viewer. An optional omission
  // lets a client ask whether it would still know a reporter without the subject.
  paths(root, omit) {
    return paths(this, root, omit)
  }
  canConverse(members) {
    if (!Array.isArray(members) || members.length < 2 || new Set(members).size !== members.length)
      return false
    return members.every((id) => {
      const from = this.paths(id)
      return members.every((peer) => from.has(peer))
    })
  }
  canMessage(from, to) {
    return from !== to && this.paths(from).has(to) && this.paths(to).has(from)
  }
  // A reply to an intermediary cannot reopen an inaccessible root thread.
  threadOpen(author, target) {
    for (let ancestor = target; ancestor; ) {
      if (
        (ancestor.author !== author && !this.canMessage(author, ancestor.author)) ||
        this.removed.has(ancestor.id) ||
        this.archived.has(ancestor.id) ||
        this.withdrawn.has(ancestor.id) ||
        this.forks.has(ancestor.author)
      )
        return false
      ancestor = ancestor.body.type === 'reply' ? this.events.get(ancestor.body.parent) : undefined
    }
    return true
  }
  // Replay keeps a reply or vote whatever the graph looked like when it
  // arrived. Ask again when showing one, so copies of the same records agree.
  shows(e) {
    const target = this.events.get(e.body.parent)
    return (
      this.events.get(e.id) === e &&
      !this.archived.has(e.id) &&
      !this.withdrawn.has(e.id) &&
      !this.forks.has(e.author) &&
      !!target &&
      this.threadOpen(e.author, target)
    )
  }
  concerns(root, subject) {
    const paths = this.paths(root, subject),
      full = this.paths(root)
    const branches = new Map()
    const sources = []
    for (const r of this.reports.values()) {
      if (r.to !== subject || !full.has(r.author)) continue
      const path = paths.get(r.author)
      const weight = path ? 2 ** -Math.max(0, path.length - 2) : 0
      if (path) {
        const branch = path[1] ?? root
        branches.set(branch, Math.max(branches.get(branch) ?? 0, weight))
      }
      sources.push({ ...r, weight, path })
    }
    const total = [...branches.values()].reduce((s, w) => s + w, 0)
    return { sources, branches: branches.size, total }
  }
  // Which intermediaries, individually removed, would break this path entirely?
  gateways(root, subject) {
    return gateways(this, root, subject)
  }
  async make(who, body, time) {
    if (this.forks.has(who.id))
      throw new HistoryConflict(
        'This key has conflicting histories. Start a fresh profile and relink in person.',
      )
    let prev = this.heads.get(who.id) ?? null
    if (who.device) {
      if (!currentDevice(this, who.id, who.device, who.grant))
        throw new DeviceInactive('This device no longer has access.')
      if (!deviceAllowed(body.type)) throw Error('Use your original device for this action.')
      prev = this.devices.get(who.grant).head
    }
    if (body.type === 'vote' || body.type === 'report') {
      const prior = this.choices.get(pair(who.id, body.type + '/' + (body.to ?? body.parent)))
      if (time === undefined && prior) time = Math.max(Date.now(), prior.time + 1)
    }
    return sign(who, prev, body, time)
  }
  async ingest(input, fresh = false, persist) {
    return this.accept(input, fresh ? 'fresh' : 'strict', persist)
  }
  // Reserved for complete historical streams. Current writes always use ingest.
  async replay(input) {
    return this.accept(input, 'replay')
  }
  async replayRecord(event) {
    if (!verified.has(event)) return this.replay(wireOf(event))
    return this.#applyVerified(event, 'replay')
  }
  async accept(input, mode, persist) {
    const event = await verify(input)
    verified.add(event)
    return this.#applyVerified(event, mode, persist)
  }
  async #applyVerified(event, mode, persist) {
    const code = event.body.type === 'profile' ? await codeFor(event.author) : ''
    // Each mutable step below is synchronous. If another ingestion won the
    // race during hashing, validate again against its committed prefix.
    for (;;) {
      if (this.events.has(event.id)) return event
      const prior = this.tip
      const checkpoint = encode(await hash('llap.log.v1\n' + (prior ?? '') + '\n' + event.id))
      if (this.tip !== prior) continue
      let archive = false,
        fork = false,
        disabled = false,
        conflict = false
      // A later primary checkpoint may select a branch. Validate the entire
      // body even on a conflicting branch before retaining a replay record.
      if (event.v === 2) {
        try {
          checkDevice(this, event)
        } catch (error) {
          if (
            mode !== 'replay' ||
            (!(error instanceof DeviceInactive) && !(error instanceof DeviceConflict))
          )
            throw error
          disabled = true
          conflict = error instanceof DeviceConflict
        }
      }
      try {
        this.validate(event, mode === 'fresh', mode === 'replay')
      } catch (error) {
        if (mode !== 'replay') throw error
        if (error instanceof Superseded) archive = true
        else if (
          error instanceof HistoryConflict &&
          event.v === 1 &&
          this.people.has(event.author) &&
          ((event.prev === null && event.body.type === 'profile') ||
            (event.prev !== null &&
              this.events.get(event.prev)?.v === 1 &&
              this.events.get(event.prev)?.author === event.author))
        ) {
          archive = true
          fork = true
        } else throw error
      }
      persist?.(event)
      if (archive || disabled) {
        if (disabled) this.withdrawn.add(event.id)
        if (archive) this.archived.add(event.id)
        this.events.set(event.id, event)
        if (fork) this.quarantine(event)
        else if (conflict) retire(this, event.grant, event.grant, 'conflict')
        else if (!disabled) this.advance(event)
      } else this.apply(event, code)
      if (event.body.type === 'mail') this.seal(event)
      this.checkpoints.push(checkpoint)
      return event
    }
  }
  // One envelope key signed twice, perhaps once on each of two streams, is
  // one message. Every copy keeps the same record whichever arrived first.
  seal(e) {
    const key = e.author + '/' + e.body.box.ephemeral
    const ids = Object.freeze([...(this.envelopes.get(key) ?? []), e.id])
    this.envelopes.set(key, ids)
    if (ids.length > 1) this.settle(ids)
  }
  settle(ids) {
    if (this.forks.has(this.events.get(ids[0]).author)) return
    const live = ids.filter((id) => !this.withdrawn.has(id)).sort()
    for (const id of ids) {
      if (id === live[0] || this.withdrawn.has(id)) this.archived.delete(id)
      else this.archived.add(id)
    }
  }
  quarantine(e) {
    invalidate(this)
    const a = e.author
    if (!this.forks.has(a)) {
      const sibling = [...this.events.values()].find(
        (v) => v.v === 1 && v.id !== e.id && v.author === a && v.prev === e.prev,
      )
      this.forks.set(a, [sibling?.id ?? this.heads.get(a), e.id].sort())
      this.rebuildDeviceEffects()
    }
  }
  validate(e, fresh, historical = false) {
    const { author: a, body: b, time } = e
    if (time > Date.now() + 120000 || (fresh && b.type === 'meet' && time <= Date.now() - windowMs))
      throw Error('Check your clock and try again.')
    if (e.v === 1 && (this.forks.has(a) || (this.heads.get(a) ?? null) !== e.prev))
      throw new HistoryConflict('This profile changed. Refresh and try again.')
    if (!this.people.has(a) && b.type !== 'profile') throw Error('Create your profile first.')
    if (b.type === 'device') checkControl(this, e, historical)
    // Paths are a rule for new records. A stored record keeps its place
    // whatever order two copies met in, and each view checks paths again.
    if (b.type === 'mail') {
      validateMail(this, e, historical)
      if (!historical && !this.canConverse(b.members))
        throw new Superseded('Every participant needs a current path to every other participant.')
      if (!historical && this.envelopes.has(a + '/' + b.box.ephemeral))
        throw Error('Message already sent.')
    }
    if ('to' in b) {
      if (!this.people.has(b.to) || b.to === a) throw Error('Choose another person with a profile.')
      if (b.type === 'dm' && !historical && !this.canMessage(a, b.to))
        throw new Superseded('You need a path to each other to message.')
      if (b.type === 'report' && b.reason && !historical && !this.paths(a).has(b.to))
        throw new Superseded('You’re no longer connected.')
    }
    if ('parent' in b) {
      const target = this.events.get(b.parent)
      if (!target || !['post', 'reply'].includes(target.body.type))
        throw Error('Cannot find that post or reply.')
      if (b.type === 'remove') {
        if (target.author !== a) throw Error('Only the author can remove this.')
      } else if (!historical && !this.threadOpen(a, target))
        throw new Superseded('This conversation is unavailable.')
    }
    if (b.type === 'profile') {
      const old = this.people.get(a)
      if (old && old.box !== b.box) throw Error('Message key cannot change.')
    }
    if (b.type === 'dm' && this.messages.has(pair(a, b.to) + '/' + b.iv))
      throw Error('Message already sent.')
    if (b.type === 'meet') {
      for (const id of b.epoch) {
        const cut = this.events.get(id)
        if (
          !cut ||
          cut.body.type !== 'cut' ||
          !(
            (cut.author === a && cut.body.to === b.to) ||
            (cut.author === b.to && cut.body.to === a)
          )
        )
          throw Error('Unknown link history.')
      }
      if (this.blocked(a, b.to)) throw new Superseded('This link is blocked.')
      if (canon(b.epoch) !== canon(this.epoch(a, b.to)))
        throw new Superseded('That link has changed. Start again.')
      const other = this.meets.get(pair(b.to, a))
      if (
        fresh &&
        other &&
        Math.abs(other.time - time) < windowMs &&
        other.time <= Date.now() - windowMs
      )
        throw Error('The other confirmation expired. Ask them to confirm again.')
    }
  }
  // The same two streams can arrive interleaved differently. Pair a ceremony
  // exactly once in (signed time, record ID) order within its cut epoch.
  confirm(e, t) {
    const a = e.author,
      key = [a, t].sort().join('/')
    const history = addConfirmation(this.confirmations.get(key), e)
    this.confirmations.set(key, history)
    const { mine, theirs, match, renewed } = confirmations(history, a)
    for (const [p, q, half] of [
      [a, t, mine],
      [t, a, theirs],
    ]) {
      const key = pair(p, q)
      if (half) this.meets.set(key, half)
      else this.meets.delete(key)
      if (match) {
        this.edges.get(p).add(q)
        this.checked.set(key, match.time)
      } else {
        this.edges.get(p).delete(q)
        this.checked.delete(key)
      }
      if (renewed) this.renewed.add(key)
      else this.renewed.delete(key)
    }
  }
  advance(e) {
    if (e.v === 2) updateDevice(this, { ...this.devices.get(e.grant), head: e.id })
    else this.heads.set(e.author, e.id)
  }
  choice(e) {
    const b = e.body,
      target = b.to ?? b.parent
    const key = pair(e.author, b.type + '/' + target),
      prior = this.choices.get(key)
    if (prior && (prior.time > e.time || (prior.time === e.time && prior.id >= e.id))) return
    this.choices.set(key, e)
    if (b.type === 'report') {
      if (b.reason) this.reports.set(pair(e.author, b.to), { ...b, author: e.author })
      else this.reports.delete(pair(e.author, b.to))
    } else this.votes.set(pair(e.author, b.parent), b.value)
  }
  rebuildDeviceEffects() {
    invalidate(this)
    for (const index of [
      this.votes,
      this.reports,
      this.choices,
      this.removed,
      this.confirmations,
      this.meets,
      this.renewed,
      this.checked,
    ])
      index.clear()
    for (const adj of this.edges.values()) adj.clear()
    for (const ids of this.envelopes.values()) if (ids.length > 1) this.settle(ids)
    for (const e of this.activeEvents()) {
      const b = e.body
      if (
        b.type === 'meet' &&
        !this.blocked(e.author, b.to) &&
        canon(b.epoch) === canon(this.epoch(e.author, b.to))
      )
        this.confirm(e, b.to)
      if (b.type === 'vote' || b.type === 'report') this.choice(e)
      if (b.type === 'remove') this.removed.add(b.parent)
    }
  }
  apply(e, code) {
    if (['profile', 'cut', 'meet'].includes(e.body.type)) invalidate(this)
    const { author: a, body: b, time } = e
    switch (b.type) {
      case 'device':
        applyControl(this, e)
        break
      case 'profile': {
        const old = this.people.get(a)
        this.people.set(a, { ...b, id: a, code })
        if (!old) this.edges.set(a, new Set())
        break
      }
      case 'meet': {
        this.confirm(e, b.to)
        break
      }
      case 'cut': {
        const t = b.to
        this.confirmations.delete([a, t].sort().join('/'))
        this.renewed.delete(pair(a, t))
        this.renewed.delete(pair(t, a))
        this.cuts.set(pair(a, t), e.id)
        if (b.block) this.blocks.add(pair(a, t))
        else this.blocks.delete(pair(a, t))
        this.checked.delete(pair(a, t))
        this.checked.delete(pair(t, a))
        this.edges.get(a).delete(t)
        this.edges.get(t).delete(a)
        this.meets.delete(pair(a, t))
        this.meets.delete(pair(t, a))
        break
      }
      case 'report':
      case 'vote':
        this.choice(e)
        break
      case 'remove':
        this.removed.add(b.parent)
        break
      case 'dm': {
        const stamp = pair(a, b.to) + '/' + b.iv
        this.messages.add(stamp)
        break
      }
    }
    this.events.set(e.id, e)
    this.advance(e)
  }
}
export function wireOf({ id: _, ...wire }) {
  // A private service can load a sealed payload lazily from SQLite. Make
  // the wire record independent of that service and its lifetime.
  if (wire.body?.type === 'mail') wire.body = Object.freeze({ ...wire.body })
  return wire
}
