import {
  canon,
  codeFor,
  sign,
  verify,
  type Identity,
  type Wire,
  type Body,
  type SignedEvent,
} from './events.ts'
type Of<K extends Body['type']> = Extract<Body, { type: K }>
export type Profile = Of<'profile'> & { code: string; id: string }
export const windowMs = 10 * 60_000
const pair = (a: string, b: string) => a + '/' + b
export class Network {
  events = new Map<string, SignedEvent>()
  heads = new Map<string, string>()
  people = new Map<string, Profile>()
  edges = new Map<string, Set<string>>()
  renewed = new Set<string>()
  checked = new Map<string, number>()
  meets = new Map<string, SignedEvent>()
  cuts = new Map<string, string>()
  blocks = new Set<string>()
  reports = new Map<string, Of<'report'> & { author: string }>()
  votes = new Map<string, number>()
  removed = new Set<string>()
  messages = new Set<string>()
  epoch(a: string, b: string) {
    return [this.cuts.get(pair(a, b)), this.cuts.get(pair(b, a))]
      .filter((s): s is string => !!s)
      .sort()
  }
  blocked(a: string, b: string) {
    return this.blocks.has(pair(a, b)) || this.blocks.has(pair(b, a))
  }
  pending(a: string, b: string) {
    const meet = this.meets.get(pair(a, b))
    return meet && Math.abs(Date.now() - meet.time) < windowMs
  }
  // Paths exclude people blocked by or blocking the viewer. An optional omission
  // lets a client ask whether it would still know a reporter without the subject.
  paths(root: string, omit?: string) {
    const paths = new Map<string, string[]>()
    if (!this.people.has(root) || root === omit) return paths
    paths.set(root, [root])
    for (const [id, path] of paths)
      for (const next of this.edges.get(id)!)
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
    return sign(who, this.heads.get(who.id) ?? null, body, time)
  }
  async ingest(input: unknown, fresh = false) {
    const event = await verify(input)
    const code = event.body.type === 'profile' ? await codeFor(event.author) : ''
    this.apply(event, code, fresh)
    return event
  }
  // Call only after verify. Synchronous, so the head check and update are atomic.
  apply(e: SignedEvent, code: string, fresh: boolean) {
    if (this.events.has(e.id)) return
    const { author: a, body: b, time } = e
    if (time > Date.now() + 120000 || (fresh && b.type === 'meet' && time < Date.now() - windowMs))
      throw Error('Check your clock and try again.')
    if ((this.heads.get(a) ?? null) !== e.prev)
      throw Error('This profile changed. Refresh and try again.')
    if (!this.people.has(a) && b.type !== 'profile') throw Error('Create your profile first.')
    if ('to' in b) {
      if (b.type === 'dm' && !this.canMessage(a, b.to))
        throw Error('You need a path to each other to message.')
      if (!this.people.has(b.to) || b.to === a) throw Error('Choose another person with a profile.')
      if (b.type === 'report' && b.reason && !this.paths(a).has(b.to))
        throw Error('You’re no longer connected.')
    }
    if ('parent' in b) {
      const target = this.events.get(b.parent)
      if (!target || !['post', 'reply'].includes(target.body.type))
        throw Error('Cannot find that post or reply.')
      if (b.type === 'remove') {
        if (target.author !== a) throw Error('Only the author can remove this.')
      } else if (!this.paths(a).has(target.author) || this.removed.has(b.parent))
        throw Error('This conversation is unavailable.')
    }
    switch (b.type) {
      case 'profile': {
        const old = this.people.get(a)
        if (old && old.box !== b.box) throw Error('Message key cannot change.')
        this.people.set(a, { ...b, id: a, code })
        if (!old) this.edges.set(a, new Set())
        break
      }
      case 'meet': {
        const t = b.to
        if (this.blocked(a, t)) throw Error('This link is blocked.')

        if (canon(b.epoch) !== canon(this.epoch(a, t)))
          throw Error('That link has changed. Start again.')
        const other = this.meets.get(pair(t, a))
        if (
          fresh &&
          other &&
          Math.abs(other.time - time) < windowMs &&
          other.time <= Date.now() - windowMs
        )
          throw Error('The other confirmation expired. Ask them to confirm again.')
        this.meets.set(pair(a, t), e)
        if (other && Math.abs(other.time - time) < windowMs) {
          if (this.edges.get(a)!.has(t)) {
            this.renewed.add(pair(a, t))
            this.renewed.add(pair(t, a))
          }
          this.edges.get(a)!.add(t)
          this.edges.get(t)!.add(a)
          this.checked.set(pair(a, t), Math.max(time, other.time))
          this.checked.set(pair(t, a), Math.max(time, other.time))
          this.meets.delete(pair(a, t))
          this.meets.delete(pair(t, a))
        }
        break
      }
      case 'cut': {
        const t = b.to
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
        if (this.messages.has(stamp)) throw Error('Message already sent.')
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
export type Page = { events: Wire[]; next: number; more: boolean }
export async function sync(net: Network, base = '', cursor = 0, onEvent?: (w: Wire) => void) {
  let more = true
  while (more) {
    const response = await fetch(base + '/v1/events?after=' + cursor, {
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
    })
    if (!response.ok) throw Error('Couldn’t reach your network.')
    const page: Page = await response.json()
    if (
      !Array.isArray(page.events) ||
      page.next !== cursor + page.events.length ||
      (page.more && !page.events.length)
    )
      throw Error('Invalid relay page.')
    for (const w of page.events) {
      await net.ingest(w)
      onEvent?.(w)
    }
    cursor = page.next
    more = page.more
  }
  return cursor
}
