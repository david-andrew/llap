// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

export const windowMs = 10 * 60_000
const direction = (a, b) => a + '/' + b
const pairKey = (a, b) => [a, b].sort().join('/')

// Input is the verified history for one pair in one cut epoch, ordered by
// signed time and then by ASCII event ID. Consume each half at most once.
export function confirmations(history, viewer) {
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
