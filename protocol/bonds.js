// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { extension } from './extensions.js'
import { envelope, binary, id, literal, matches, sortedKeys, string } from './fields.js'
import { canSign } from './devices.js'
import { canon, encode, hash, utf } from './events.js'
import { parseJson } from './codec.js'
import { audienceSlots, checkAudience, recipientSlots } from './audience.js'
import { sealEnvelope, unseal } from './envelope.js'

// A card is an object named by a signed event. It has no key, profile,
// links, inbox or authority to speak for any of the people who list it.
const line =
  (max, required = true) =>
  (s) =>
    string(max, required)(s) &&
    s.trim() === s &&
    !/[\x00-\x1f\x7f\u0085\u2028-\u202e\u2066-\u2069]/.test(s)
const role = line(40)
const bond = (v) =>
  matches(v, { kind: literal('relationship'), fromRole: role, toRole: role }) ||
  matches(v, { kind: literal('member'), card: id, role })
const epoch = (list) => sortedKeys(list, 0, 2, (item) => item)
const invitationSize = 512
const sealed = envelope(invitationSize, 18)
const cipher = binary(invitationSize + 16)
const box = (value) => sealed(value) && cipher(value.cipher)
const opening = { nonce: id, bond }

function parse(value) {
  if (
    matches(value, {
      type: literal('card'),
      kind: (k) => k === 'community' || k === 'pet',
      name: line(64),
      about: line(240, false),
      role,
    }) ||
    matches(value, { type: literal('archive'), card: id }) ||
    matches(value, { type: literal('offer'), to: id, epoch, digest: id, box }) ||
    matches(value, { type: literal('accept'), offer: id, ...opening }) ||
    matches(value, { type: literal('end'), offer: id })
  )
    return value
  throw Error('Check the names and roles. Use one short line for each.')
}
export const bonds = extension('llap.bonds.v1', parse)
const commitment = async (from, to, epoch, terms) =>
  encode(await hash('llap.bond.v1\n' + canon({ from, to, epoch, ...terms })))
const context = (from, { to, epoch, digest }) => ({
  purpose: bonds.namespace,
  from,
  to,
  epoch,
  digest,
})
const compare = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
const current = (net, from, v) =>
  !net.blocked(from, v.to) && net.epoch(from, v.to).join() === v.epoch.join()

// Resolve dependencies by event ID, including an answer received before
// the question. Only either participant can end a proposal or relationship.
function records(net) {
  const cards = new Map(),
    offers = new Map(),
    responses = []
  for (const e of net.activeEvents()) {
    if (e.body.type !== 'app' || e.body.namespace !== bonds.namespace) continue
    let v
    try {
      v = parse(parseJson(e.body.data, 16384))
    } catch {
      continue
    }
    if (v.type === 'card') cards.set(e.id, { id: e.id, owner: e.author, ...v })
    else if (v.type === 'offer') {
      if (e.author === v.to || ![e.author, v.to].every((p) => v.box.keys.some((k) => k.slot === p)))
        continue
      offers.set(e.id, { id: e.id, from: e.author, to: v.to, value: v, answers: [] })
    } else responses.push({ e, v })
  }
  for (const { e, v } of responses) {
    if (v.type === 'archive') {
      if (cards.get(v.card)?.owner === e.author) cards.delete(v.card)
      continue
    }
    const offer = offers.get(v.offer)
    if (!offer) continue
    if (v.type === 'end' && (e.author === offer.from || e.author === offer.to))
      offers.delete(v.offer)
    if (v.type === 'accept' && e.author === offer.to)
      offer.answers.push({ id: e.id, nonce: v.nonce, bond: v.bond })
  }
  return { cards, offers }
}
function includesPerson(o, viewer) {
  return o.from === viewer || o.to === viewer
}
async function matchesCommitment(o, { nonce, bond }) {
  return (await commitment(o.from, o.to, o.value.epoch, { nonce, bond })) === o.value.digest
}
async function accepted(o) {
  for (const answer of o.answers.sort(compare))
    if (await matchesCommitment(o, answer)) return answer.bond
}

// Only the two endpoints get pending rows. Unreachable or blocked people
// stay out of profile displays. Either endpoint can still withdraw locally
// known associations through the separate inactive list.
export async function bondBook(net, viewer) {
  const start = net.tip
  const { cards: all, offers } = records(net)
  const paths = net.paths(viewer)
  const visible = (id) => paths.has(id) && !net.blocked(viewer, id)
  const cards = new Map(),
    relationships = new Map(),
    pending = new Map(),
    inactive = new Set()
  for (const item of [...all.values()].sort(compare)) {
    if (visible(item.owner))
      cards.set(item.id, {
        ...item,
        people: new Map([[item.owner, { role: item.role, offers: [] }]]),
      })
  }
  const rows = [...offers.values()].sort(compare)
  for (let offset = 0; offset < rows.length; offset += 32) {
    const part = rows.slice(offset, offset + 32)
    const answers = await Promise.all(
      part.map((o) =>
        visible(o.from) && visible(o.to) && current(net, o.from, o.value) ? accepted(o) : null,
      ),
    )
    for (const [i, o] of part.entries()) {
      const { id, from, to } = o
      const b = answers[i]
      const mine = includesPerson(o, viewer)
      if (b === null) {
        if (mine) inactive.add(id)
        continue
      }
      if (!b) {
        if (mine) pending.set(id, { id, from, to })
      } else if (b.kind === 'relationship') relationships.set(id, { id, from, to, ...b })
      else {
        const card = cards.get(b.card)
        if (card?.owner !== from) continue
        if (!card.people.has(to)) card.people.set(to, { role: b.role, offers: [] })
        card.people.get(to).offers.push(id)
      }
    }
  }
  if (net.tip !== start) throw Error('The network changed. Check the list again.')
  return { cards, relationships, pending, inactive }
}

function checkPair(net, me, from, v) {
  if (
    !canSign(net, me) ||
    (me.id !== from && me.id !== v.to) ||
    !current(net, from, v) ||
    !net.canMessage(from, v.to)
  )
    throw Error('Both people need a current path to each other.')
}
function checkTerms(cards, from, value) {
  if (!bond(value)) throw Error('Choose a short role for each person.')
  if (value.kind === 'member' && cards.get(value.card)?.owner !== from)
    throw Error('Only the person who created a current card can invite someone to it.')
}
export async function offerBond(net, me, to, proposal, expected) {
  const from = me.id,
    roster = [from, to],
    epoch = net.epoch(from, to)
  const value = structuredClone(proposal)
  checkPair(net, me, from, { to, epoch })
  checkTerms(records(net).cards, from, value)
  const slots = audienceSlots(net, roster)
  if (expected !== undefined) checkAudience(net, roster, expected)
  const terms = { nonce: encode(crypto.getRandomValues(new Uint8Array(32))), bond: value }
  const data = utf(canon(terms))
  if (data.length > invitationSize) throw Error('Shorten the roles and try again.')
  const padded = new Uint8Array(invitationSize).fill(32)
  padded.set(data)
  const offer = { type: 'offer', to, epoch, digest: await commitment(from, to, epoch, terms) }
  checkAudience(net, roster, slots)
  const encrypted = await sealEnvelope(context(from, offer), recipientSlots(net, roster), padded)
  checkPair(net, me, from, offer)
  checkAudience(net, roster, slots)
  checkTerms(records(net).cards, from, value)
  return bonds.event({ ...offer, box: encrypted })
}
async function readTerms(net, me, offer, accepting) {
  const { offers, cards } = records(net)
  const o = offers.get(offer)
  if (!o || !includesPerson(o, me.id) || (accepting && me.id !== o.to))
    throw Error('This invitation is unavailable.')
  checkPair(net, me, o.from, o.value)
  if (await accepted(o)) throw Error('This invitation was already accepted.')
  const { box } = o.value
  if (!box.keys.some((k) => k.slot === (me.grant ?? me.id)))
    throw Error('Open this invitation on a device you had when it was sent, or ask for a new one.')
  let terms
  try {
    const bytes = await unseal(context(o.from, o.value), box, me)
    terms = parseJson(bytes, invitationSize)
    if (!matches(terms, opening) || !(await matchesCommitment(o, terms))) throw Error()
  } catch {
    throw Error('Couldn’t verify this invitation. Ask for a new one.')
  }
  checkTerms(cards, o.from, terms.bond)
  checkPair(net, me, o.from, o.value)
  return terms
}
export async function openBond(net, me, offer) {
  const tip = net.tip
  const { bond } = await readTerms(net, me, offer, false)
  if (net.tip !== tip) throw Error('The network changed. Open the invitation again.')
  return bond
}
export async function acceptBond(net, me, offer) {
  const tip = net.tip
  const terms = await readTerms(net, me, offer, true)
  if (net.tip !== tip) throw Error('The network changed. Open the invitation again.')
  return bonds.event({ type: 'accept', offer, ...terms })
}
export function endBond(net, me, offer) {
  const o = records(net).offers.get(offer)
  if (!canSign(net, me) || !o || !includesPerson(o, me.id))
    throw Error('This invitation is no longer available.')
  return bonds.event({ type: 'end', offer })
}
export function archiveCard(net, me, card) {
  if (!canSign(net, me) || records(net).cards.get(card)?.owner !== me.id)
    throw Error('Only the creator can remove a card.')
  return bonds.event({ type: 'archive', card })
}

// The restricted agreement extension uses the same labels as public cards.
export { bond as bondTerms }
