// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

export const windowMs = 10 * 60_000
const direction = (a, b) => a + '/' + b
const pairKey = (a, b) => [a, b].sort().join('/')

// Input is the verified history for one pair in one cut epoch, ordered by
// signed time and then by ASCII event ID. Consume each half at most once.
export function confirmations(history, viewer) {
  if (history instanceof CheckIns) return history.view(viewer)
  let mine = null,
    theirs = null,
    match = null,
    renewed = false
  for (const event of history) {
    if (event.author === viewer) mine = event
    else theirs = event
    if (mine && theirs && Math.abs(mine.time - theirs.time) < windowMs) {
      renewed = !!match
      match = { time: event.time, mine: mine.id, theirs: theirs.id }
      mine = theirs = null
    }
  }
  return { mine, theirs, match, renewed }
}

// Store sorted runs in a persistent AVL tree. A new signature can arrive
// anywhere in the run. Copy just the path to its leaf so a staged network
// and the live network can safely share every unaffected subtree.
const empty = Object.freeze({ mine: null, theirs: null, match: null, renewed: false })

// The first event replaces the pending half from its own side. Only that
// event can pair with an incoming opposite half. If they pair, both clear
// and the rest starts empty. If the half is already too old, it survives
// only until an event from its side replaces it. Two summaries per run
// (all events and all except the first) therefore suffice for every join.
function combine(before, run) {
  const first = run.first
  const mine = first.author === run.owner
  const opposite = mine ? before.theirs : before.mine
  const pair = opposite && first.time - opposite.time < windowMs
  const after = pair ? run.tail : run.all
  const carry = !pair && run.uniform
  const match =
    after.match ??
    (pair
      ? Object.freeze({
          mine: (mine ? first : opposite).id,
          theirs: (mine ? opposite : first).id,
          time: first.time,
        })
      : before.match)
  const matched = Number(!!before.match) + Number(!!pair) + Number(!!after.match)
  return Object.freeze({
    mine: carry && !mine ? opposite : after.mine,
    theirs: carry && mine ? opposite : after.theirs,
    match,
    renewed: before.renewed || after.renewed || matched > 1,
  })
}

class CheckIns {
  constructor(owner, event, left, right) {
    this.owner = owner
    if (event) {
      this.first = this.last = event
      this.length = this.height = 1
      this.uniform = true
      this.all = Object.freeze({ ...empty, [event.author === owner ? 'mine' : 'theirs']: event })
      this.tail = empty
    } else {
      this.left = left
      this.right = right
      this.first = left.first
      this.last = right.last
      this.length = left.length + right.length
      this.height = 1 + Math.max(left.height, right.height)
      this.uniform = left.uniform && right.uniform && left.first.author === right.first.author
      this.all = combine(left.all, right)
      this.tail = combine(left.tail, right)
    }
    Object.freeze(this)
  }
  *[Symbol.iterator]() {
    if (!this.left) yield this.first
    else {
      yield* this.left
      yield* this.right
    }
  }
  view(viewer) {
    const { mine, theirs, match, renewed } = this.all
    if (viewer === this.owner) return { mine, theirs, match: match && { ...match }, renewed }
    return {
      mine: theirs,
      theirs: mine,
      match: match && { time: match.time, mine: match.theirs, theirs: match.mine },
      renewed,
    }
  }
}

const join = (left, right) => new CheckIns(left.owner, null, left, right)
function balance(left, right) {
  if (left.height > right.height + 1) {
    const { left: a, right: b } = left
    if (a.height >= b.height) return join(a, join(b, right))
    return join(join(a, b.left), join(b.right, right))
  }
  if (right.height > left.height + 1) {
    const { left: a, right: b } = right
    if (a.height <= b.height) return join(join(left, a), b)
    return join(join(left, a.left), join(a.right, b))
  }
  return join(left, right)
}

const compare = (x, y) => x.time - y.time || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)
export function addConfirmation(history, event) {
  if (!history) return new CheckIns(event.author, event)
  const { left, right } = history
  if (!left) {
    const order = compare(event, history.first)
    if (!order) return history
    const leaf = new CheckIns(history.owner, event)
    return order < 0 ? join(leaf, history) : join(history, leaf)
  }
  return compare(event, left.last) <= 0
    ? balance(addConfirmation(left, event), right)
    : balance(left, addConfirmation(right, event))
}

export const inWindow = (event, now) => !!event && Math.abs(now - event.time) < windowMs

// A half-finished check-in never erases a working link. The last pair of
// IDs, rather than a timestamp alone, identifies a completed comparison.
export function linkStatus(net, viewer, other, now = Date.now()) {
  if (!Number.isSafeInteger(now) || now < 0) throw Error('Check your clock.')
  const available =
    viewer !== other &&
    net.people.has(viewer) &&
    net.people.has(other) &&
    !net.blocked(viewer, other)
  const empty = {
    peer: other,
    available,
    direct: false,
    match: null,
    mine: null,
    theirs: null,
    expires: null,
  }
  if (!available) return empty
  const history = net.confirmations.get(pairKey(viewer, other)) ?? []
  const { mine, theirs, match } = confirmations(history, viewer)
  const current = (e) => (inWindow(e, now) ? e.id : null)
  const pending = [mine, theirs].filter((e) => inWindow(e, now))
  return {
    peer: other,
    available,
    direct: !!match,
    match,
    mine: current(mine),
    theirs: current(theirs),
    expires: pending.length ? Math.min(...pending.map((e) => e.time + windowMs)) : null,
  }
}

export function pendingLinks(net, viewer, now = Date.now()) {
  const peers = new Set()
  for (const e of net.meets.values()) {
    if (!inWindow(e, now)) continue
    if (e.author === viewer) peers.add(e.body.to)
    else if (e.body.to === viewer) peers.add(e.author)
  }
  return [...peers]
    .map((peer) => linkStatus(net, viewer, peer, now))
    .filter((s) => s.expires !== null)
    .sort((a, b) => a.expires - b.expires || (a.peer < b.peer ? -1 : a.peer === b.peer ? 0 : 1))
}

// A cut is a public, primary-only operation. It resets the whole epoch.
// Never offer this shortcut on an established link, even during a refresh.
export function withdrawConfirmation(net, me, peer, expected) {
  const state = linkStatus(net, me.id, peer)
  if (me.device || me.grant) throw Error('Use your original device to withdraw a confirmation.')
  if (
    !state.available ||
    state.direct ||
    !state.mine ||
    state.mine !== expected ||
    state.theirs ||
    net.meets.get(direction(me.id, peer))?.id !== expected
  )
    throw Error('This confirmation changed. Check the link again.')
  return { type: 'cut', to: peer, block: false }
}

// An unanswered first confirmation ends with its window. A signed time cannot
// show when an answer was really made, so the signer resets the pair. Every
// copy that receives the reset then ignores a late or backdated answer.
// List the halves this signing stream left unanswered. Never a check-in.
export function lapsedConfirmations(net, me, now = Date.now()) {
  if (!Number.isSafeInteger(now) || now < 0) throw Error('Check your clock.')
  const lapsed = []
  for (const e of net.meets.values()) {
    if (e.author !== me.id || (e.grant ?? null) !== (me.grant ?? null)) continue
    const peer = e.body.to
    if (now - e.time < windowMs || net.blocked(me.id, peer)) continue
    if (!confirmations(net.confirmations.get(pairKey(me.id, peer)) ?? [], me.id).match)
      lapsed.push({ peer, half: e.id })
  }
  return lapsed.sort((a, b) => (a.peer < b.peer ? -1 : 1))
}
// Take the list before accepting more history and reset each entry on the
// result, whether its half is still open or an answer just completed it.
export function lapseConfirmation(net, me, peer, half) {
  if (me.device || me.grant) throw Error('Use your original device to reset a confirmation.')
  const { mine, match, renewed } = confirmations(
    net.confirmations.get(pairKey(me.id, peer)) ?? [],
    me.id,
  )
  if (
    net.blocked(me.id, peer) ||
    !(match ? match.mine === half && !renewed : mine?.id === half)
  )
    throw Error('This confirmation changed. Check the link again.')
  return { type: 'cut', to: peer, block: false }
}
