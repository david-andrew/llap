// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Both participants approve an exact set of readers before a relationship
// or membership is visible. Never turn one person's private offer into a
// public acceptance. The offer's salted commitment is independently signed.
import { canon, encode, hash } from './events.js'
import { id, literal, matches, sortedKeys } from './fields.js'
import { extension } from './extensions.js'
import { parseJson } from './codec.js'
import { bondTerms } from './bonds.js'
import { canSign } from './devices.js'
import {
  canReadShare,
  checkShare,
  openShare,
  prepareShare,
  previewShare,
  shares,
} from './sharing.js'

const epoch = (v) => sortedKeys(v, 0, 2, (x) => x)
const audience = (v) => sortedKeys(v, 2, 72, (x) => x)
const opening = { nonce: id, bond: bondTerms }
const intent = { type: literal('intent'), ...opening, members: audience, slots: audience }
const approval = { type: literal('approval'), offer: id, ...opening }
const epochMatches = (net, o) => net.epoch(o.from, o.to).join() === o.epoch.join()
const eligible = (net, o) => net.canMessage(o.from, o.to) && epochMatches(net, o)
const participant = (o, me) => o.from === me.id || o.to === me.id
const changed = () => {
  throw Error('This invitation changed. Ask for a new one.')
}
function parse(v) {
  if (
    matches(v, { type: literal('offer'), to: id, epoch, digest: id }) ||
    matches(v, { type: literal('end'), offer: id })
  )
    return v
  throw Error('Check the invitation.')
}
const agreements = extension('llap.agreements.v1', parse)
export const agreementApp = agreements.namespace
async function commitment({ from, to, epoch }, { nonce, bond, members, slots }) {
  return encode(
    await hash('llap.agreement.v1\n' + canon({ from, to, epoch, nonce, bond, members, slots })),
  )
}

export async function proposeAgreement(net, me, to, terms, expected) {
  const start = net.tip
  const from = me.id
  const { members, slots } = checkShare(net, from, expected)
  if (!canSign(net, me) || from === to || !members.includes(to) || !net.canMessage(from, to))
    throw Error('Include the person you’re inviting.')
  if (!bondTerms(terms)) throw Error('Choose a short role for each person.')
  const offer = { from, to, epoch: net.epoch(from, to) }
  const data = {
    type: 'intent',
    members,
    slots,
    nonce: encode(crypto.getRandomValues(new Uint8Array(32))),
    bond: structuredClone(terms),
  }
  const digest = await commitment(offer, data)
  const series = await prepareShare(net, me, agreementApp, data, previewShare(net, from, [to]))
  if (net.tip !== start) changed()
  series.push(agreements.event({ type: 'offer', to, epoch: offer.epoch, digest }))
  return series
}

// Resolve all public references by signed ID, never arrival order. The
// previous event of an offer is a restricted intent in that same stream.
function records(net) {
  const proposals = new Map()
  const ends = []
  for (const e of net.activeEvents()) {
    if (e.body.type !== 'app' || e.body.namespace !== agreementApp) continue
    let v
    try {
      v = parse(parseJson(e.body.data, 16384))
    } catch {
      continue
    }
    if (v.type === 'end') ends.push({ id: v.offer, author: e.author })
    else if (v.to !== e.author)
      proposals.set(e.id, {
        id: e.id,
        from: e.author,
        to: v.to,
        epoch: v.epoch,
        digest: v.digest,
        intent: e.prev,
      })
  }
  for (const { id, author } of ends) {
    const o = proposals.get(id)
    if (o && (author === o.from || author === o.to)) proposals.delete(id)
  }
  return proposals
}

export function endAgreement(net, me, id) {
  const offer = records(net).get(id)
  if (!offer || !canSign(net, me) || !participant(offer, me)) changed()
  return agreements.event({ type: 'end', offer: id })
}

async function readIntent(net, me, o, record, keys) {
  if (!record || record.author !== o.from || !participant(o, me)) return
  const { value, members } = await openShare(net, me, record, keys.get(record.id))
  if (
    !matches(value, intent) ||
    members.length !== 2 ||
    !members.includes(o.to) ||
    ![o.from, o.to].every((k) => value.members.includes(k)) ||
    (await commitment(o, value)) !== o.digest
  )
    return
  return value
}

export async function acceptAgreement(net, me, id, keys = new Map()) {
  const start = net.tip
  const offer = records(net).get(id)
  if (!offer || me.id !== offer.to || !eligible(net, offer) || !canSign(net, me)) changed()
  if ((await readAgreements(net, me, keys)).get(id)?.state !== 'pending') changed()
  const record = shares(net, agreementApp).find((row) => row.id === offer.intent)
  const data = await readIntent(net, me, offer, record, keys)
  if (!data) changed()
  const { nonce, bond, members, slots } = data
  // The invitee must still be able to send to these same people and devices.
  const expected = { members, slots, rule: members.filter((k) => k !== me.id) }
  const series = await prepareShare(
    net,
    me,
    agreementApp,
    { type: 'approval', offer: id, nonce, bond },
    expected,
  )
  if (net.tip !== start) changed()
  return series
}

export async function readAgreements(net, me, keys = new Map()) {
  const start = net.tip
  const result = new Map()
  const proposals = records(net)
  if (!proposals.size) return result
  const encrypted = new Map(shares(net, agreementApp).map((e) => [e.id, e]))
  const intents = new Set([...proposals.values()].map((o) => o.intent))
  const visible = net.paths(me.id)
  for (const o of proposals.values()) {
    const { from, to, id } = o
    if (!participant(o, me)) continue
    const row = { id, from, to, limited: true, state: 'inactive' }
    result.set(id, row)
    if (!eligible(net, o)) continue
    row.state = 'pending'
    try {
      const data = await readIntent(net, me, o, encrypted.get(o.intent), keys)
      if (data) {
        row.bond = data.bond
        row.members = data.members
        row.slots = data.slots
      }
    } catch {
      // The person can still decline or withdraw from another device.
    }
  }
  for (const record of encrypted.values()) {
    if (intents.has(record.id) || !canReadShare(net, me, record)) continue
    try {
      const { value, members } = await openShare(net, me, record, keys.get(record.id))
      if (!matches(value, approval)) continue
      const o = proposals.get(value.offer)
      if (
        !o ||
        encrypted.get(o.intent)?.author !== o.from ||
        record.author !== o.to ||
        !members.includes(o.from) ||
        !eligible(net, o) ||
        !visible.has(o.from) ||
        !visible.has(o.to)
      )
        continue
      const { id, from, to } = o
      const slots = record.box.keys.map((k) => k.slot)
      if ((await commitment(o, { ...value, members, slots })) !== o.digest) continue
      const prior = result.get(id)
      if (prior?.state === 'accepted' && prior.approval < record.id) continue
      result.set(id, {
        id,
        from,
        to,
        limited: true,
        state: 'accepted',
        members,
        bond: value.bond,
        approval: record.id,
      })
    } catch {
      // An invalid answer cannot grant a membership or silence a proposal.
    }
  }
  if (net.tip !== start) changed()
  return result
}

// Cards are supplied by the application, which knows its private card
// format. A verified agreement can add only a role offered by that owner.
export function includeAgreements(book, rows) {
  for (const row of [...rows.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const { id, from, to, bond, state } = row
    if (state === 'inactive') book.inactive.add(id)
    else if (state === 'pending') book.pending.set(id, row)
    else if (bond.kind === 'relationship') book.relationships.set(id, { ...row, ...bond })
    else {
      const card = book.cards.get(bond.card)
      if (!card || card.owner !== from || from === to) continue
      const member = card.people.get(to)
      if (!member) card.people.set(to, { role: bond.role, offers: [id], agreement: row })
      else member.offers.push(id)
    }
  }
  return book
}
