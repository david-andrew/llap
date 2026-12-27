// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { id, matches, literal, string, sortedKeys, decode } from './fields.js'
import { utf, parseJson } from './codec.js'
import { sealEnvelope, unseal, retainKey } from './envelope.js'
import { canSign, archivedGrant } from './devices.js'
import { recipientSlots, audienceSlots, checkAudience } from './audience.js'
import { maxAttachmentBytes, mediaReference, sealMedia, unsealMedia } from './media.js'
export { recipientSlots, maxAttachmentBytes }

export const maxMembers = 8
export const maxLetter = 64000
export const maxVoiceMs = 30_000
const byteLimit = 256 * 1024
const context = (author, members) => ({ purpose: 'mail', author, members })
const allowedTitle = (limit) => (text) =>
  string(limit, true)(text) && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(text)
const optional = { reply: id, group: allowedTitle(64) }
const signatures = new Map([
  ['audio/webm', [0x1a, 0x45, 0xdf, 0xa3]],
  ['audio/ogg', [0x4f, 0x67, 0x67, 0x53]],
  ['audio/mp4', [0x66, 0x74, 0x79, 0x70]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
])
// This checks only the declared container. A reader must still treat the
// content, claimed duration and decoded dimensions as untrusted.
function attachment(data) {
  const shared = {
    text: string(2000),
    ...(data && Object.hasOwn(data, 'file')
      ? { file: mediaReference }
      : { data: string(Math.ceil((maxAttachmentBytes * 4) / 3)) }),
  }
  if (
    !matches(
      data,
      {
        ...shared,
        mode: literal('photo'),
        mime: literal('image/jpeg'),
        alt: allowedTitle(200),
      },
      optional,
    ) &&
    !matches(
      data,
      {
        ...shared,
        mode: literal('voice'),
        mime: (v) => v !== 'image/jpeg' && signatures.has(v),
        duration: (v) => Number.isSafeInteger(v) && v > 0 && v <= maxVoiceMs,
      },
      optional,
    )
  )
    return false
  if (data.file) return true
  const bytes = decode(data.data)
  if (bytes.length < 12 || bytes.length > maxAttachmentBytes) return false
  const offset = data.mime === 'audio/mp4' ? 4 : 0
  if (!signatures.get(data.mime).every((byte, i) => bytes[i + offset] === byte)) return false
  return data.mode !== 'photo' || (bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9)
}
// A fixed plaintext size hides the choice (including removal) and lets
// readers skip large letters and attachments when indexing reactions.
export const reactionChoices = Object.freeze(
  '❤️ 👍 😂 😮 😢 🙏 🔥 🎉 👏 💯 😍 🥰 😆 🥹 🤣 😭 🤔 😅 😬 😡 👀 😎 🙂 🫡 🫶 💪 👎 🤝 ✅ ❌ 🙌 🥳 💔 🤯 🤗 🖖'.split(
    ' ',
  ),
)
const reactionBytes = 128
// One viewport can acknowledge a batch, even when messages arrive out of order.
// Never infer visibility for skipped IDs from a clock or a high-water mark.
export const seenTargets = (ids) => sortedKeys(ids, 1, 40, (key) => key)
const seen = { mode: literal('seen'), targets: seenTargets }
const seenBytes = (count) => (count <= 2 ? 128 : count <= 10 ? 512 : 2048)
const controlLengths = new Set([128, 512, 2048].map((n) => Math.ceil(((n + 16) * 4) / 3)))
export const possibleMailControl = (e) =>
  e?.body.type === 'mail' && controlLengths.has(e.body.box.cipher.length)

const reaction = {
  mode: literal('reaction'),
  target: id,
  emoji: (value) => value === null || reactionChoices.includes(value),
}
export const possibleReaction = (e) =>
  e?.body.type === 'mail' && e.body.box.cipher.length === Math.ceil(((reactionBytes + 16) * 4) / 3)

export function conversationTarget(net, members, key) {
  const target = net.events.get(key)
  if (!target || net.withdrawn.has(key) || net.archived.has(key) || net.forks.has(target.author))
    return
  const group =
    target.body.type === 'mail'
      ? target.body.members
      : target.body.type === 'dm'
        ? [target.author, target.body.to].sort()
        : []
  if (group.length === members.length && group.every((id, i) => id === members[i])) return target
}

export const reactionTarget = conversationTarget

function validMail(data, members) {
  if (
    !matches(data, reaction) &&
    !matches(data, seen) &&
    !matches(data, { mode: literal('message'), text: string(2000, true) }, optional) &&
    !matches(
      data,
      { mode: literal('letter'), subject: allowedTitle(150), text: string(maxLetter, true) },
      optional,
    ) &&
    !attachment(data)
  )
    throw Error('Check the message, length and any attachment.')
  if (members.length === 2 && data.group) throw Error('Only groups have a group name.')
  return data
}
export function roster(members) {
  if (!Array.isArray(members)) throw Error('Select the people you want to talk with.')
  const sorted = [...members].sort()
  if (!sortedKeys(sorted, 2, maxMembers, (k) => k))
    throw Error('Choose two to eight different profiles.')
  return sorted
}
export const conversationId = (members) => roster(members).join('.')
export async function prepareMail(net, me, members, data, expected) {
  const audience = roster(members)
  if (!canSign(net, me) || !audience.includes(me.id) || !net.canConverse(audience))
    throw Error('Everyone needs a current path to everyone else.')
  const initial = audienceSlots(net, audience)
  if (expected !== undefined) checkAudience(net, audience, expected)
  const payload = validMail(structuredClone(data), audience)
  let bytes = utf(JSON.stringify(payload))
  if (payload.mode === 'reaction' || payload.mode === 'seen') {
    const receipt = payload.mode === 'seen'
    const targets = receipt ? payload.targets : [payload.target]
    for (const key of targets) {
      const original = conversationTarget(net, audience, key)
      if (!original || (receipt && original.author === me.id))
        throw Error('Choose a message in this conversation.')
    }
    const padded = new Uint8Array(receipt ? seenBytes(targets.length) : reactionBytes).fill(32)
    padded.set(bytes)
    bytes = padded
  }
  if (bytes.length > byteLimit) throw Error('Shorten this letter and try again.')
  const box = await sealEnvelope(context(me.id, audience), recipientSlots(net, audience), bytes)
  checkAudience(net, audience, initial)
  if (!canSign(net, me) || !net.canConverse(audience)) throw Error('Check the connection again.')
  return { type: 'mail', members: audience, box }
}

// Only upload the cipher and day count beside the signed event. The file
// reference, including its key, goes through prepareMail once, never in clear.
export async function prepareFileMail(net, me, members, data, expected, origin, days) {
  const audience = roster(members)
  const slots = expected === undefined ? audienceSlots(net, audience) : [...expected]
  checkAudience(net, audience, slots)
  const draft = validMail(structuredClone(data), audience)
  if (!draft.data || !audience.includes(me.id) || !net.canConverse(audience) || !canSign(net, me))
    throw Error('Choose a photo or voice note in a current conversation.')
  const { message, upload } = await sealMedia(me.id, audience, draft, origin, days)
  const body = await prepareMail(net, me, audience, message, slots)
  return { body, upload }
}

// A fresh send must cover exactly all current devices. A historical replay
// may predate a grant or revocation and must still name real, known slots.
export function validateMail(net, e, historical) {
  const { members, box } = e.body
  const actual = new Set(box.keys.map((p) => p.slot))
  if (
    !members.includes(e.author) ||
    !members.every((key) => net.people.has(key) && actual.has(key)) ||
    (e.v === 2 && !actual.has(e.grant))
  )
    throw Error('A message must include its sender and all listed profiles.')
  for (const slot of actual) {
    if (
      !members.includes(slot) &&
      !members.includes(net.devices.get(slot)?.owner) &&
      !(historical && members.includes(archivedGrant(net, slot)?.author))
    )
      throw Error('Unknown message recipient.')
  }
  if (!historical) {
    const expected = recipientSlots(net, members)
    if (expected.size !== actual.size || [...expected.keys()].some((slot) => !actual.has(slot)))
      throw Error('The device list changed. Refresh before sending.')
  }
}
export function canOpen(net, me, e) {
  return (
    e?.body.type === 'mail' &&
    net.events.get(e.id) === e &&
    !net.withdrawn.has(e.id) &&
    !net.archived.has(e.id) &&
    canSign(net, me) &&
    e.body.members.includes(me.id) &&
    net.canConverse(e.body.members)
  )
}
export async function openMail(net, me, e, retained) {
  if (!canOpen(net, me, e)) throw Error('This conversation is unavailable.')
  const { members, box } = e.body
  const bytes = await unseal(context(e.author, members), box, me, retained)
  const decoded = validMail(parseJson(bytes, byteLimit), members)
  if (!canOpen(net, me, e)) throw Error('This conversation is unavailable.')
  if (decoded.mode === 'reaction' && bytes.length !== reactionBytes)
    throw Error('Unexpected reaction size.')
  if (decoded.mode === 'seen') {
    if (bytes.length !== seenBytes(decoded.targets.length)) throw Error('Unexpected receipt size.')
    Object.freeze(decoded.targets)
  }
  if (decoded.file) Object.freeze(decoded.file)
  return Object.freeze(decoded)
}
export async function openFileMail(net, me, e, retained, access, signal) {
  const data = await openMail(net, me, e, retained)
  if (!data.file || !access) throw Error('This file needs the original conversation service.')
  const current = () => {
    signal?.throwIfAborted()
    if (!canOpen(net, me, e)) throw Error('This conversation is unavailable.')
  }
  const file = await unsealMedia(e.author, e.body.members, data, access.origin, () => {
    current()
    return access.readMedia(e.id, signal)
  })
  current()
  return Object.freeze(validMail(file, e.body.members))
}
export async function messageKeyForSync(net, me, e) {
  if (!canOpen(net, me, e)) throw Error('This conversation is unavailable.')
  const { members, box } = e.body
  return retainKey(context(e.author, members), box, me)
}
