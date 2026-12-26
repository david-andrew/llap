// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// A one-code introduction to a data channel, independent of any rendezvous
// server. This does not authorize a link or grant access to a device.
import { utf, parseJson, readBounded } from './codec.js'
import { encode, decode, canon, hash } from './events.js'
import { id, matches, signature, literal, string } from './fields.js'
import { signed, validate } from './statement.js'
import { inspectDevice } from './pairing.js'
import { invitationText, readInvitation } from './encounter.js'

export const nearbyPrefix = 'llap:near:1:'
const invalid = () => Error('Use the current code on the other screen.')
const kind = 'nearby'
const limit = 12288
const fields = {
  v: literal(1),
  purpose: (v) => v === 'meet' || v === 'approve',
  from: id,
  box: id,
  ref: string(2048, true),
  reply: (v) => v === null || id(v),
  sdp: string(8192, true),
  sig: signature,
}
const digest = async (text) => encode(await hash(text))
const transform = (bytes, stream) =>
  readBounded(new Blob([bytes]).stream().pipeThrough(stream), limit)
function dataOnly(sdp) {
  if (!/^([\x20-\x7e]+\r\n)+$/.test(sdp)) return false
  const lines = sdp.split('\r\n')
  const media = lines.filter((l) => l.startsWith('m='))
  const candidates = lines.filter((l) => l.startsWith('a=candidate:'))
  return (
    media.length === 1 &&
    /^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/.test(media[0]) &&
    candidates.length > 0 &&
    candidates.length <= 16 &&
    candidates.every((l) => /^a=candidate:\S+ 1 udp \d+ \S+ \d+ typ host( |$)/i.test(l)) &&
    lines.some((l) => l.startsWith('a=fingerprint:sha-256 '))
  )
}
export async function nearbyCode(me, { ticket, request }, sdp, offer = null) {
  const purpose = ticket ? 'meet' : 'approve'
  const record = await signed(kind, me, {
    v: 1,
    purpose,
    from: me.device ?? me.id,
    box: me.box,
    ref: ticket ? invitationText(ticket) : offer ? await digest(request) : request,
    reply: offer === null ? null : await digest(offer),
    sdp,
  })
  if (!matches(record, fields) || !dataOnly(sdp)) throw invalid()
  const code =
    nearbyPrefix + encode(await transform(utf(canon(record)), new CompressionStream('gzip')))
  if (code.length > 2200) throw invalid()
  return code
}

// Device offers carry the signed request itself. The original device answers
// only after approval. The encrypted file is independently checked as usual.
export async function readNearby(code, { offer, purpose = 'meet', request } = {}) {
  if (!string(2200)(code) || !code.startsWith(nearbyPrefix)) throw invalid()
  const bytes = await transform(
    decode(code.slice(nearbyPrefix.length)),
    new DecompressionStream('gzip'),
  )
  const record = parseJson(bytes, limit)
  if (!matches(record, fields) || !dataOnly(record.sdp)) throw invalid()
  const { from, box, ref, reply, sdp } = record
  if (record.purpose !== purpose) throw invalid()
  if (reply !== null && (!offer || reply !== (await digest(offer)))) throw invalid()
  let peer
  if (purpose === 'approve') {
    if (request === undefined) {
      if (reply !== null) throw invalid()
      peer = await inspectDevice(ref)
      if (peer.request.key !== from || peer.request.box !== box) throw invalid()
    } else {
      if (!reply || ref !== (await digest(request))) throw invalid()
      await inspectDevice(request)
      peer = { key: from, box }
    }
  } else {
    peer = await readInvitation(ref)
    if (
      box !== peer.box ||
      invitationText(peer) !== ref ||
      from !== (peer.grant?.body.key ?? peer.slot)
    )
      throw invalid()
  }
  await validate(kind, from, record)
  return { peer, from, sdp, answer: !!reply }
}
