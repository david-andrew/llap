// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// One in-person meeting. A ticket and a connected data channel confer no
// graph access. Only two ordinary, independently signed meet events can link.
import { matches, id, signature, literal, instant, personName, string } from './fields.js'
import { utf, parseJson } from './codec.js'
import { hash, canon, encode, decode, verify } from './events.js'
import { signed, validate, label } from './statement.js'
import { canSign, checkControl, devicesFor, signingHead } from './devices.js'
import { freshNonce, sealSignal, openSignal, slotOf } from './live.js'
import { fingerprint } from './words.js'
import { merge, unpackMeeting, pack } from './transfer.js'
import { inventory, knownIds } from './channel.js'
import { historyTips } from './changes.js'
import { wireOf } from './network.js'

const lifetime = 5 * 60_000
const context = { purpose: 'encounter', v: 1 }
const domain = 'encounter.signal'
export const invitationPrefix = 'llap:meet:1:'
export const deviceInvitationPrefix = 'llap:meet:2:'
export const isMeetingCode = (text) =>
  typeof text === 'string' &&
  (text.startsWith(invitationPrefix) || text.startsWith(deviceInvitationPrefix))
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
// The slot addresses the screen, while cuts, blocks and graph edges address
// the person. The signed grant is a proof of delegation, never a new event.
const delegated = {
  ...shape,
  v: literal(2),
  grant: (g) => g?.v === 1 && g.body?.type === 'device' && g.body.action === 'grant',
}
const ticketShape = (v) => matches(v, v?.v === 2 ? delegated : shape)
export const invitationOwner = (ticket) => ticket.grant?.author ?? ticket.slot
const signer = (ticket) => ticket.grant?.body.key ?? ticket.slot
const sameDevice = (ticket, source) =>
  ticket.v === 2
    ? source.grant === ticket.slot && source.device === signer(ticket)
    : source.grant === undefined && source.device === undefined
const checked = new WeakSet()
const issued = new WeakSet()
const alive = (ticket) =>
  ticket.expires > Date.now() && ticket.expires <= Date.now() + lifetime + 120000
const ownCut = (net, me, other) => net.cuts.get(me.id + '/' + invitationOwner(other)) ?? null
const current = (net, me, self) =>
  issued.has(self) &&
  alive(self) &&
  canSign(net, me) &&
  me.id === invitationOwner(self) &&
  slotOf(me) === self.slot &&
  sameDevice(self, me) &&
  me.box === self.box &&
  self.name === net.people.get(me.id)?.name
export function availableInvitation(net, me, other) {
  if (!checked.has(other) || !alive(other)) return false
  const owner = invitationOwner(other)
  if (owner === me.id || net.blocked(me.id, owner)) return false
  const known = net.people.get(owner)
  if (!other.grant) return !known || known.box === other.box
  const permission = net.devices.get(other.slot)
  if (permission)
    return (
      permission.state === 'active' &&
      permission.owner === owner &&
      permission.key === signer(other) &&
      permission.box === other.box
    )
  // An unknown grant may extend a history we haven't received yet. Reject a
  // known conflict now. The transfer must contain the full active chain later.
  if (net.events.has(other.slot) || known?.box === other.box) return false
  if (net.events.has(other.grant.prev)) {
    if (net.heads.get(owner) !== other.grant.prev) return false
    try {
      checkControl(net, other.grant)
      return true
    } catch {
      return false
    }
  }
  return (
    !known || !devicesFor(net, owner).some((d) => d.key === signer(other) || d.box === other.box)
  )
}
const expired = () => Error('This invitation changed or expired. Open a new one together.')
const invalid = () => Error('These details don’t match this meeting.')
async function verifyInvitation(data) {
  const ticket = structuredClone(data)
  if (!ticketShape(ticket)) throw invalid()
  if (!alive(ticket)) throw expired()
  if (ticket.grant) {
    const grant = await verify(ticket.grant)
    if (
      grant.id !== ticket.slot ||
      grant.body.box !== ticket.box ||
      grant.author === grant.body.key ||
      !grant.prev ||
      grant.time > Date.now() + 120000
    )
      throw invalid()
    ticket.grant = Object.freeze(wireOf(grant))
  }
  if (utf(canon(ticket)).length > 1400) throw invalid()
  await validate('encounter.invite', signer(ticket), ticket)
  checked.add(ticket)
  return Object.freeze(ticket)
}

export async function invitation(net, me, roomKey) {
  if (!canSign(net, me) || !id(roomKey)) throw Error('Use an active device to meet in person.')
  const room = encode(await hash('llap.encounter.room.v1\n' + roomKey))
  const ticket = await verifyInvitation(
    await signed('encounter.invite', me, {
      ...(me.device ? { v: 2, grant: wireOf(net.events.get(me.grant)) } : { v: 1 }),
      slot: slotOf(me),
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
  if (ticket.v === 1) return invitationPrefix + encode(utf(canon(ticket)))
  // Keep a phone code about the same size as a v1 invitation. Every field
  // except the two decimal times is canonical unpadded base64url.
  const g = ticket.grant
  return (
    deviceInvitationPrefix +
    [
      g.author,
      g.prev,
      g.time,
      g.body.key,
      g.body.box,
      g.sig,
      ticket.room,
      ticket.nonce,
      ticket.expires,
      encode(utf(ticket.name)),
      ticket.sig,
    ].join('.')
  )
}
const unreadable = () => Error('Use the meeting code on the other screen.')
async function readDeviceCode(text) {
  const parts = text.slice(deviceInvitationPrefix.length).split('.')
  if (parts.length !== 11) throw unreadable()
  const [author, prev, issuedAt, key, box, proof, room, nonce, until, encodedName, sig] = parts
  const time = Number(issuedAt),
    expires = Number(until)
  if (!instant(time) || String(time) !== issuedAt || !instant(expires) || String(expires) !== until)
    throw unreadable()
  const name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    decode(encodedName),
  )
  const grant = {
    v: 1,
    author,
    prev,
    time,
    body: { type: 'device', action: 'grant', key, box },
    sig: proof,
  }
  const slot = encode(await hash(canon(grant)))
  return verifyInvitation({ v: 2, slot, box, name, room, nonce, expires, grant, sig })
}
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
  if (!isMeetingCode(text)) {
    const hash = text.indexOf('#')
    if (hash < 1 || !isMeetingCode(text.slice(hash + 1))) throw unreadable()
    browserAddress(text.slice(0, hash))
    text = text.slice(hash + 1)
  }
  if (text.startsWith(deviceInvitationPrefix)) return readDeviceCode(text)
  const data = parseJson(decode(text.slice(invitationPrefix.length)), 1400)
  if (data?.v !== 1) throw unreadable()
  return verifyInvitation(data)
}

// A capability in both signed descriptions lets older screens keep their
// original frame order. It carries no inventory before the word check.
const capability = 'a=llap-reuse:1'
export const offerHistoryReuse = (sdp) => sdp.replace(/^m=/m, capability + '\r\nm=')
const completed = new WeakSet()
export function encounterHandshake(net, me, self, peer = null, challenge = null) {
  const guest = peer !== null
  if (
    !current(net, me, self) ||
    (guest ? !id(challenge) || !availableInvitation(net, me, peer) : challenge !== null)
  )
    throw expired()
  const first = guest ? challenge : freshNonce()
  const deadline = Date.now() + 60000
  let second = guest ? freshNonce() : null,
    prior = null,
    step = 0,
    reuse = true,
    busy = false,
    meeting
  let myCut = guest ? ownCut(net, me, peer) : null,
    theirCut
  const valid = () =>
    current(net, me, self) &&
    (!peer || (availableInvitation(net, me, peer) && myCut === ownCut(net, me, peer)))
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
        invite: ticketShape,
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
        if (!availableInvitation(net, me, other)) throw invalid()
        await validate(domain, signer(other), record)
        if (!peer) myCut = ownCut(net, me, other)
        peer = other
        theirCut = record.cut
        second = record.second
      }
      if (step && !record.sdp.split('\r\n').includes(capability)) reuse = false
      prior = encode(await hash(label('encounter.transcript', record)))
      check()
      step++
      if (step === 3) {
        const epoch = Object.freeze([myCut, theirCut].filter(Boolean).sort())
        const session = prior
        const print = fingerprint(await hash(label('encounter.compare', { session, epoch })))
        check()
        meeting = Object.freeze({ self, peer, session, epoch, print, myCut, theirCut, reuse })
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
    encounter: true,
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
  const to = invitationOwner(peer)
  let advertised,
    mine = false,
    theirs = false,
    closed = false,
    writing = false,
    sentHead,
    sentOwnerHead,
    savedHead,
    expectedHead,
    expectedOwnerHead,
    finished = false
  const check = (graph = net) => {
    if (
      closed ||
      !current(graph, me, self) ||
      !availableInvitation(graph, me, peer) ||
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
      await validate('encounter.accept', signer(peer), proof)
      check()
      if (theirs) throw invalid()
      theirs = true
    },
    reuse: meeting.reuse,
    inventory() {
      both()
      if (!meeting.reuse || advertised) throw invalid()
      const text = inventory(net)
      advertised = Array.from(net.events.values())
      return text
    },
    share: (have) =>
      exclusive(async () => {
        both()
        if (
          sentHead ||
          (meeting.reuse ? !advertised || typeof have !== 'string' : have !== undefined)
        )
          throw invalid()
        const known = meeting.reuse ? knownIds(have) : null
        const copy = net.copy()
        const packet = await pack(copy, me)
        // Keep the original signed count, order and checkpoint. A peer can
        // save bytes with a hint but cannot insert a record by claiming it.
        if (known) {
          const indices = new Map()
          for (const key of known) indices.set(key, indices.size)
          let i = 0
          for (const key of copy.events.keys()) {
            if (indices.has(key)) packet.events[i] = indices.get(key)
            i++
          }
        }
        both()
        sentHead = signingHead(copy, me.id, self.slot)
        sentOwnerHead = copy.heads.get(me.id)
        return JSON.stringify(packet)
      }),
    prepare: (raw) =>
      exclusive(async () => {
        both()
        if (!sentHead || expectedHead) throw invalid()
        const remote = await unpackMeeting(raw, advertised)
        if (
          remote.sender !== to ||
          !sameDevice(peer, remote) ||
          remote.net.people.get(to)?.name !== peer.name ||
          !availableInvitation(remote.net, me, peer)
        )
          throw invalid()
        const { next } = await merge(net, remote.net)
        check(next)
        if (
          signingHead(next, me.id, self.slot) !== sentHead ||
          next.heads.get(me.id) !== sentOwnerHead ||
          signingHead(next, to, peer.slot) !== signingHead(remote.net, to, peer.slot) ||
          next.heads.get(to) !== remote.net.heads.get(to) ||
          (next.cuts.get(to + '/' + me.id) ?? null) !== theirCut ||
          canon(next.epoch(me.id, to)) !== canon(epoch)
        )
          throw Error('One of your profiles changed. Start again with the latest updates.')
        const event = await next.ingest(await next.make(me, { type: 'meet', to, epoch }), true)
        both()
        savedHead = event.id
        expectedHead = signingHead(next, to, peer.slot)
        expectedOwnerHead = next.heads.get(to)
        return {
          next,
          wire: wireOf(event),
          receipt: { slot: peer.slot, tips: historyTips(remote.net) },
        }
      }),
    finish: (raw) =>
      exclusive(async () => {
        both()
        if (!expectedHead || finished) throw invalid()
        const wire = parseJson(raw, 2048)
        if (
          wire?.v !== peer.v ||
          !sameDevice(peer, wire) ||
          signingHead(net, me.id, self.slot) !== savedHead ||
          (me.device && net.heads.get(me.id) !== sentOwnerHead) ||
          net.heads.get(to) !== expectedOwnerHead ||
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
