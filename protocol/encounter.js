// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// One in-person meeting. A ticket and a connected data channel confer no
// graph access. Only two ordinary, independently signed meet events can link.
import { matches, id, signature, literal, instant, personName, string } from './fields.js'
import { utf, parseJson } from './codec.js'
import { hash, canon, encode, decode } from './events.js'
import { signed, validate, label } from './statement.js'
import { canSign } from './devices.js'
import { freshNonce, sealSignal, openSignal } from './live.js'
import { fingerprint } from './words.js'
import { merge, unpack, pack } from './transfer.js'
import { historyTips } from './changes.js'
import { wireOf } from './network.js'

const lifetime = 5 * 60_000
const context = { purpose: 'encounter', v: 1 }
const domain = 'encounter.signal'
export const invitationPrefix = 'llap:meet:1:'
const shape = {
  v: literal(1),
  slot: id,
  box: id,
  name: personName,
  room: id,
  nonce: id,
  expires: instant,
  sig: signature,
}
const checked = new WeakSet()
const issued = new WeakSet()
const alive = (ticket) =>
  ticket.expires > Date.now() && ticket.expires <= Date.now() + lifetime + 120000
const ownCut = (net, me, other) => net.cuts.get(me.id + '/' + other.slot) ?? null
const current = (net, me, self) =>
  issued.has(self) &&
  alive(self) &&
  !me.device &&
  canSign(net, me) &&
  me.id === self.slot &&
  me.box === self.box &&
  self.name === net.people.get(me.id)?.name
function available(net, me, other) {
  const known = net.people.get(other.slot)
  return (
    checked.has(other) &&
    alive(other) &&
    other.slot !== me.id &&
    !net.blocked(me.id, other.slot) &&
    (!known || known.box === other.box)
  )
}
const expired = () => Error('This invitation changed or expired. Open a new one together.')
const invalid = () => Error('These details don’t match this meeting.')
async function verifyInvitation(data) {
  const ticket = structuredClone(data)
  if (!matches(ticket, shape)) throw invalid()
  if (!alive(ticket)) throw expired()
  await validate('encounter.invite', ticket.slot, ticket)
  checked.add(ticket)
  return Object.freeze(ticket)
}

export async function invitation(net, me, roomKey) {
  if (me.device || !canSign(net, me) || !id(roomKey))
    throw Error('Use your active original device for a one-scan meeting.')
  const room = encode(await hash('llap.encounter.room.v1\n' + roomKey))
  const ticket = await verifyInvitation(
    await signed('encounter.invite', me, {
      v: 1,
      slot: me.id,
      box: me.box,
      name: net.people.get(me.id).name,
      room,
      nonce: freshNonce(),
      expires: Date.now() + lifetime,
    }),
  )
  issued.add(ticket)
  return ticket
}

export function invitationText(ticket) {
  if (!checked.has(ticket) || !alive(ticket)) throw expired()
  return invitationPrefix + encode(utf(canon(ticket)))
}
const unreadable = () => Error('Use a one-scan invitation from the other screen.')
function browserAddress(address) {
  if (
    typeof address !== 'string' ||
    address.length > 384 ||
    !/^https?:\/\//.test(address) ||
    /[\x00-\x20\x7f\\?#]/.test(address)
  )
    throw unreadable()
  let url
  try {
    url = new URL(address)
  } catch {
    throw unreadable()
  }
  const loopback =
    url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (
    (!loopback && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.href.length > 384
  )
    throw unreadable()
  return url.href
}

// Use a fixed, locally configured application URL. The fragment carries the
// self-contained ticket. A scanner never fetches or trusts the wrapper URL.
export function invitationLink(ticket, address) {
  const link = browserAddress(address) + '#' + invitationText(ticket)
  if (link.length > 2048) throw Error('Use a shorter app address or plain invitation text.')
  return link
}
export function readInvitation(text) {
  if (typeof text !== 'string' || text.length > 2048) throw unreadable()
  if (!text.startsWith(invitationPrefix)) {
    const hash = text.indexOf('#')
    if (hash < 1 || !text.startsWith(invitationPrefix, hash + 1)) throw unreadable()
    browserAddress(text.slice(0, hash))
    text = text.slice(hash + 1)
  }
  return verifyInvitation(parseJson(decode(text.slice(invitationPrefix.length)), 1400))
}

const completed = new WeakSet()
export function encounterHandshake(net, me, self, peer = null, challenge = null) {
  const guest = peer !== null
  if (
    !current(net, me, self) ||
    (guest ? !id(challenge) || !available(net, me, peer) : challenge !== null)
  )
    throw expired()
  const first = guest ? challenge : freshNonce()
  const deadline = Date.now() + 60000
  let second = guest ? freshNonce() : null,
    prior = null,
    step = 0,
    busy = false,
    meeting
  let myCut = guest ? ownCut(net, me, peer) : null,
    theirCut
  const valid = () =>
    current(net, me, self) &&
    (!peer || (available(net, me, peer) && myCut === ownCut(net, me, peer)))
  const check = () => {
    if (!valid() || Date.now() >= deadline) throw expired()
  }
  const next = async (write, input) => {
    check()
    if (busy || step >= 3 || write !== (guest === (step % 2 === 0))) throw invalid()
    busy = true
    try {
      const kind = ['knock', 'offer', 'answer'][step]
      const fields = {
        v: literal(1),
        kind: literal(kind),
        first: literal(first),
        second: second ? literal(second) : id,
        prior: literal(prior),
        invite: (v) => matches(v, shape),
        to: id,
        cut: (c) => c === null || id(c),
        sdp: step ? string(48 * 1024, true) : literal(''),
      }
      let record, encoded
      if (write) {
        const data = {
          v: 1,
          kind,
          first,
          second,
          prior,
          invite: self,
          to: peer.nonce,
          cut: myCut,
          sdp: input,
        }
        if (!matches(data, fields)) throw invalid()
        record = await signed(domain, me, data)
        encoded = await sealSignal(peer, record, context)
      } else {
        record = await openSignal(me, input, context)
        if (
          !matches(record, { ...fields, sig: signature }) ||
          record.to !== self.nonce ||
          (peer && canon(peer) !== canon(record.invite)) ||
          (theirCut !== undefined && theirCut !== record.cut)
        )
          throw invalid()
        const other = peer ?? (await verifyInvitation(record.invite))
        if (!available(net, me, other)) throw invalid()
        await validate(domain, other.slot, record)
        if (!peer) myCut = ownCut(net, me, other)
        peer = other
        theirCut = record.cut
        second = record.second
      }
      prior = encode(await hash(label('encounter.transcript', record)))
      check()
      step++
      if (step === 3) {
        const epoch = Object.freeze([myCut, theirCut].filter(Boolean).sort())
        const session = prior
        const print = fingerprint(await hash(label('encounter.compare', { session, epoch })))
        check()
        meeting = Object.freeze({ self, peer, session, epoch, print, myCut, theirCut })
        completed.add(meeting)
      }
      return write ? encoded : record.sdp
    } finally {
      busy = false
    }
  }
  return Object.freeze({
    challenge: first,
    dataOnly: true,
    allowed: () => !!peer && valid(),
    get peer() {
      return peer
    },
    get complete() {
      return !!meeting
    },
    get meeting() {
      return meeting
    },
    write: (sdp = '') => next(true, sdp),
    read: (packet) => next(false, packet),
  })
}

// Keep this state local to one channel. The application persists each returned
// graph atomically before handing the resulting signed event to the peer.
export function ceremony(net, me, meeting) {
  if (!completed.has(meeting)) throw invalid()
  const { self, peer, session, epoch, myCut, theirCut } = meeting
  const to = peer.slot
  let mine = false,
    theirs = false,
    closed = false,
    writing = false,
    sentHead,
    expectedHead,
    finished = false
  const check = (graph = net) => {
    if (
      closed ||
      !current(graph, me, self) ||
      !available(graph, me, peer) ||
      myCut !== ownCut(graph, me, peer)
    )
      throw expired()
  }
  const both = () => {
    check()
    if (!mine || !theirs) throw Error('Both people must confirm the same words first.')
  }
  const exclusive = async (work) => {
    if (writing) throw invalid()
    writing = true
    try {
      return await work()
    } finally {
      writing = false
    }
  }
  check()
  return Object.freeze({
    get mine() {
      return mine
    },
    get theirs() {
      return theirs
    },
    get finished() {
      return finished
    },
    close() {
      closed = true
    },
    confirm: () =>
      exclusive(async () => {
        check()
        if (mine) throw invalid()
        const ok = await signed('encounter.accept', me, { v: 1, from: me.id, to, session })
        check()
        mine = true
        return canon(ok)
      }),
    async accept(text) {
      check()
      const proof = parseJson(text, 1024)
      if (
        !matches(proof, {
          v: literal(1),
          session: literal(session),
          to: literal(me.id),
          from: literal(to),
          sig: signature,
        })
      )
        throw invalid()
      await validate('encounter.accept', to, proof)
      check()
      if (theirs) throw invalid()
      theirs = true
    },
    share: () =>
      exclusive(async () => {
        both()
        if (sentHead) throw invalid()
        const copy = net.copy()
        const packet = await pack(copy, me)
        both()
        sentHead = copy.heads.get(me.id)
        return JSON.stringify(packet)
      }),
    prepare: (raw) =>
      exclusive(async () => {
        both()
        if (!sentHead || expectedHead) throw invalid()
        const remote = await unpack(raw)
        if (
          remote.sender !== to ||
          remote.device ||
          remote.net.people.get(to)?.name !== peer.name ||
          remote.net.people.get(to)?.box !== peer.box
        )
          throw invalid()
        const { next } = await merge(net, remote.net)
        check(next)
        if (
          next.heads.get(me.id) !== sentHead ||
          next.heads.get(to) !== remote.net.heads.get(to) ||
          (next.cuts.get(to + '/' + me.id) ?? null) !== theirCut ||
          canon(next.epoch(me.id, to)) !== canon(epoch)
        )
          throw Error('One of your profiles changed. Start again with the latest updates.')
        const event = await next.ingest(await next.make(me, { type: 'meet', to, epoch }), true)
        both()
        expectedHead = next.heads.get(to)
        return { next, wire: wireOf(event), receipt: { slot: to, tips: historyTips(remote.net) } }
      }),
    finish: (raw) =>
      exclusive(async () => {
        both()
        if (!expectedHead || finished) throw invalid()
        const wire = parseJson(raw, 2048)
        if (
          wire?.v !== 1 ||
          wire.author !== to ||
          wire.prev !== expectedHead ||
          wire.body?.type !== 'meet' ||
          wire.body.to !== me.id ||
          canon(wire.body.epoch) !== canon(epoch)
        )
          throw invalid()
        const next = net.copy()
        await next.ingest(wire, true)
        check(next)
        if (!next.edges.get(me.id)?.has(to) || !next.canMessage(me.id, to)) throw invalid()
        finished = true
        return next
      }),
  })
}
