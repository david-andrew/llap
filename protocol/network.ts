import {
  canon,
  hash,
  encode,
  codeFor,
  sign,
  verify,
  type Identity,
  type Wire,
  type Body,
  type SignedEvent,
} from './events.ts'
export { sync, type Page } from './history.ts'
export class HistoryConflict extends Error {}
// A valid statement may have lost its context before two replicas met.
class Superseded extends Error {}
type Of<K extends Body['type']> = Extract<Body, { type: K }>
export type Profile = Of<'profile'> & { code: string; id: string }
export const windowMs = 10 * 60_000
const pair = (a: string, b: string) => a + '/' + b
export class Network {
  // One digest per verified log prefix. Local order is meaningful only for this replica.
  checkpoints: string[] = []
  get tip() {
    return this.checkpoints.at(-1) ?? null
  }
  events = new Map<string, SignedEvent>()
  archived = new Set<string>()
  forks = new Map<string, string[]>();
  *activeEvents() {
    for (const e of this.events.values())
      if (!this.archived.has(e.id) && !this.forks.has(e.author)) yield e
  }
  heads = new Map<string, string>()
  people = new Map<string, Profile>()
  edges = new Map<string, Set<string>>()
  renewed = new Set<string>()
  checked = new Map<string, number>()
  meets = new Map<string, SignedEvent>()
  private confirmations = new Map<string, SignedEvent[]>()
  cuts = new Map<string, string>()
  blocks = new Set<string>()
  reports = new Map<string, Of<'report'> & { author: string }>()
  votes = new Map<string, number>()
  removed = new Set<string>()
  messages = new Set<string>()
  copy() {
    const next = new Network()
    next.checkpoints = [...this.checkpoints]
    next.events = new Map(this.events)
    next.archived = new Set(this.archived)
    next.forks = new Map(this.forks)
    next.confirmations = new Map(this.confirmations)
    next.heads = new Map(this.heads)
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
    return next
  }
  replace(next: Network) {
    if (
      next.events.size < this.events.size ||
      (next.checkpoints[this.events.size - 1] ?? null) !== this.tip
    )
      throw new HistoryConflict('Refusing to replace an existing history.')
    Object.assign(this, next)
  }
  epoch(a: string, b: string) {
    return [this.cuts.get(pair(a, b)), this.cuts.get(pair(b, a))]
      .filter((s): s is string => !!s)
      .sort()
  }
  blocked(a: string, b: string) {
    return (
      this.forks.has(a) ||
      this.forks.has(b) ||
      this.blocks.has(pair(a, b)) ||
      this.blocks.has(pair(b, a))
    )
  }
  pending(a: string, b: string) {
    const meet = this.meets.get(pair(a, b))
    return !this.blocked(a, b) && meet && Math.abs(Date.now() - meet.time) < windowMs
  }
  // Paths exclude people blocked by or blocking the viewer. An optional omission
  // lets a client ask whether it would still know a reporter without the subject.
  paths(root: string, omit?: string) {
    const paths = new Map<string, string[]>()
    if (!this.people.has(root) || this.forks.has(root) || root === omit) return paths
    paths.set(root, [root])
    for (const [id, path] of paths)
      for (const next of [...this.edges.get(id)!].sort())
        if (!paths.has(next) && next !== omit && !this.blocked(root, next))
          paths.set(next, [...path, next])
    return paths
  }
  canMessage(from: string, to: string) {
    return from !== to && this.paths(from).has(to) && this.paths(to).has(from)
  }
  concerns(root: string, subject: string) {
    const paths = this.paths(root, subject),
      full = this.paths(root)
    const branches = new Map<string, number>()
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
  gateways(root: string, subject: string) {
    return (this.paths(root).get(subject) ?? [])
      .slice(1, -1)
      .filter((v) => !this.paths(root, v).has(subject))
  }
  async make(who: Identity, body: Body, time?: number) {
    if (this.forks.has(who.id))
      throw new HistoryConflict(
        'This key has conflicting histories. Start a fresh profile and relink in person.',
      )
    return sign(who, this.heads.get(who.id) ?? null, body, time)
  }
  async ingest(input: unknown, fresh = false, persist?: (e: SignedEvent) => void) {
    return this.accept(input, fresh ? 'fresh' : 'strict', persist)
  }
  // Reserved for complete historical streams. Current writes always use ingest.
  async replay(input: unknown) {
    return this.accept(input, 'replay')
  }
  private async accept(
    input: unknown,
    mode: 'fresh' | 'strict' | 'replay',
    persist?: (e: SignedEvent) => void,
  ) {
    const event = await verify(input)
    const code = event.body.type === 'profile' ? await codeFor(event.author) : ''
    // Each mutable step below is synchronous. If another ingestion won the
    // race during hashing, validate again against its committed prefix.
    for (;;) {
      if (this.events.has(event.id)) return event
      const prior = this.tip
      const checkpoint = encode(await hash('llap.log.v1\n' + (prior ?? '') + '\n' + event.id))
      if (this.tip !== prior) continue
      let archive = false,
        fork = false
      try {
        this.validate(event, mode === 'fresh')
      } catch (error) {
        if (mode !== 'replay') throw error
        if (error instanceof Superseded) archive = true
        else if (
          error instanceof HistoryConflict &&
          this.people.has(event.author) &&
          ((event.prev === null && event.body.type === 'profile') ||
            (event.prev !== null && this.events.get(event.prev)?.author === event.author))
        ) {
          archive = true
          fork = true
        } else throw error
      }
      persist?.(event)
      if (archive) {
        this.archived.add(event.id)
        this.events.set(event.id, event)
        if (fork) this.quarantine(event)
        else this.heads.set(event.author, event.id)
      } else this.apply(event, code)
      this.checkpoints.push(checkpoint)
      return event
    }
  }
  private quarantine(e: SignedEvent) {
    const a = e.author
    if (!this.forks.has(a)) {
      const sibling = [...this.events.values()].find(
        (v) => v.id !== e.id && v.author === a && v.prev === e.prev,
      )
      this.forks.set(a, [sibling?.id ?? this.heads.get(a)!, e.id].sort())
      for (const other of this.edges.get(a) ?? []) this.edges.get(other)?.delete(a)
      this.edges.get(a)?.clear()
    }
  }
  private validate(e: SignedEvent, fresh: boolean) {
    const { author: a, body: b, time } = e
    if (time > Date.now() + 120000 || (fresh && b.type === 'meet' && time < Date.now() - windowMs))
      throw Error('Check your clock and try again.')
    if (this.forks.has(a) || (this.heads.get(a) ?? null) !== e.prev)
      throw new HistoryConflict('This profile changed. Refresh and try again.')
    if (!this.people.has(a) && b.type !== 'profile') throw Error('Create your profile first.')
    if ('to' in b) {
      if (!this.people.has(b.to) || b.to === a) throw Error('Choose another person with a profile.')
      if (b.type === 'dm' && !this.canMessage(a, b.to))
        throw new Superseded('You need a path to each other to message.')
      if (b.type === 'report' && b.reason && !this.paths(a).has(b.to))
        throw new Superseded('You’re no longer connected.')
    }
    if ('parent' in b) {
      const target = this.events.get(b.parent)
      if (!target || !['post', 'reply'].includes(target.body.type))
        throw Error('Cannot find that post or reply.')
      if (b.type === 'remove') {
        if (target.author !== a) throw Error('Only the author can remove this.')
      } else {
        // A reply to an intermediary cannot reopen an inaccessible root thread.
        let ancestor: SignedEvent | undefined = target
        while (ancestor) {
          if (
            (ancestor.author !== a && !this.canMessage(a, ancestor.author)) ||
            this.removed.has(ancestor.id) ||
            this.archived.has(ancestor.id)
          )
            throw new Superseded('This conversation is unavailable.')
          ancestor =
            ancestor.body.type === 'reply' ? this.events.get(ancestor.body.parent) : undefined
        }
      }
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
  private confirm(e: SignedEvent, t: string) {
    const a = e.author,
      key = [a, t].sort().join('/')
    const history = [...(this.confirmations.get(key) ?? []), e].sort(
      (x, y) => x.time - y.time || (x.id < y.id ? -1 : 1),
    )
    this.confirmations.set(key, history)
    for (const [p, q] of [
      [a, t],
      [t, a],
    ]) {
      this.meets.delete(pair(p, q))
      this.edges.get(p)!.delete(q)
      this.renewed.delete(pair(p, q))
      this.checked.delete(pair(p, q))
    }
    for (const event of history) {
      const p = event.author,
        q = p === a ? t : a
      const other = this.meets.get(pair(q, p))
      this.meets.set(pair(p, q), event)
      if (other && event.time - other.time < windowMs) {
        for (const [u, v] of [
          [a, t],
          [t, a],
        ]) {
          if (this.edges.get(u)!.has(v)) this.renewed.add(pair(u, v))
          this.edges.get(u)!.add(v)
          this.checked.set(pair(u, v), event.time)
          this.meets.delete(pair(u, v))
        }
      }
    }
  }
  private apply(e: SignedEvent, code: string) {
    const { author: a, body: b, time } = e
    switch (b.type) {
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
        this.edges.get(a)!.delete(t)
        this.edges.get(t)!.delete(a)
        this.meets.delete(pair(a, t))
        this.meets.delete(pair(t, a))
        break
      }
      case 'report':
        if (b.reason) this.reports.set(pair(a, b.to), { ...b, author: a })
        else this.reports.delete(pair(a, b.to))
        break
      case 'vote':
        this.votes.set(pair(a, b.parent), b.value)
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
    this.heads.set(a, e.id)
  }
}
export function wireOf({ id: _, ...wire }: SignedEvent): Wire {
  return wire
}
