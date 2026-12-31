// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { id, binary, matches, literal, string, sortedKeys, decode } from './fields.js'
import { utf, parseJson, readBounded } from './codec.js'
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
const stickerSizes = [4096, 16384, 32768, 65536, 90112]
const cipherLength = (n) => Math.ceil(((n + 16) * 4) / 3)
const reactionLengths = new Set([reactionBytes, 512, ...stickerSizes].map(cipherLength))
const controlLengths = new Set([...reactionLengths, cipherLength(2048)])
export const possibleMailControl = (e) =>
  e?.body.type === 'mail' && controlLengths.has(e.body.box.cipher.length)

// Private, mutual recognition within an existing network. These records
// never create graph edges, grant recovery authority or shorten a route.
const friendBytes = 512
const friend = (data) =>
  matches(data, {
    mode: literal('friend'),
    action: literal('ask'),
    epoch: (ids) => sortedKeys(ids, 0, 2, (k) => k),
  }) ||
  matches(data, { mode: literal('friend'), action: literal('accept'), target: id }) ||
  matches(data, {
    mode: literal('friend'),
    action: literal('end'),
    targets: (ids) => sortedKeys(ids, 1, 10, (k) => k),
  })

const reaction = {
  mode: literal('reaction'),
  target: id,
  emoji: (value) => value === null || reactionChoices.includes(value),
}
// A tap sets one choice explicitly, so retries and two devices can never
// increment the same profile twice. Keep early single-choice mail readable.
export const reactionLabel = (v) =>
  allowedTitle(32)(v) &&
  v.trim() === v &&
  v.normalize('NFC') === v &&
  /[^\p{C}\p{Z}\p{M}]/u.test(v) &&
  !/[\x80-\x9f\u2028\u2029]/u.test(v)
const switchChoice = {
  mode: literal('reaction'),
  target: id,
  active: (v) => typeof v === 'boolean',
}
export const maxStickerBytes = 65536
const integer = (lo, hi) => (v) => Number.isInteger(v) && v >= lo && v <= hi
const stickerImage = (v) =>
  matches(v, {
    name: reactionLabel,
    edge: integer(16, 64),
    frames: integer(1, 24),
    ms: integer(100, 5000),
    pixels: binary(1, maxStickerBytes),
  })
const validReaction = (data) =>
  matches(data, reaction) ||
  matches(data, { ...switchChoice, emoji: reactionLabel }) ||
  matches(data, { ...switchChoice, sticker: id }) ||
  matches(data, { ...switchChoice, active: literal(true), sticker: stickerImage })

const stickerSource = (data) => typeof data.sticker === 'object'
function reactionSize(data) {
  if (!Object.hasOwn(data, 'active')) return reactionBytes
  if (!stickerSource(data)) return 512
  // Reserve room for every permitted name, even with JSON escapes.
  return stickerSizes.find((size) => size >= data.sticker.pixels.length + 512)
}
export const possibleReaction = (e) =>
  e?.body.type === 'mail' && reactionLengths.has(e.body.box.cipher.length)

// Decode on display only. Never hand a sender-controlled URL, image format,
// file metadata or unbounded animation to the browser.
export async function stickerPixels(image) {
  if (!stickerImage(image)) throw Error('Invalid sticker.')
  const size = image.edge ** 2 * 4 * image.frames
  const bytes = await readBounded(
    new Blob([decode(image.pixels)]).stream().pipeThrough(new DecompressionStream('gzip')),
    size,
  )
  if (bytes.length !== size) throw Error('Incomplete sticker.')
  return new Uint8ClampedArray(bytes.buffer)
}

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
    !(members.length === 2 && friend(data)) &&
    !validReaction(data) &&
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
  if (payload.mode === 'friend') {
    if (payload.action === 'ask') {
      if (payload.epoch.join() !== net.epoch(...audience).join())
        throw Error('This connection has changed.')
    } else {
      for (const id of payload.targets ?? [payload.target]) {
        const request = conversationTarget(net, audience, id)
        if (!request || (payload.action === 'accept' && request.author === me.id))
          throw Error('Check this request again.')
      }
    }
    const padded = new Uint8Array(friendBytes).fill(32)
    padded.set(bytes)
    bytes = padded
  }
  if (payload.mode === 'reaction' || payload.mode === 'seen') {
    const receipt = payload.mode === 'seen'
    const targets = receipt ? payload.targets : [payload.target]
    for (const key of targets) {
      const original = conversationTarget(net, audience, key)
      if (!original || (receipt && original.author === me.id))
        throw Error('Choose a message in this conversation.')
    }
    if (typeof payload.sticker === 'string' && !conversationTarget(net, audience, payload.sticker))
      throw Error('Choose a sticker from this conversation.')
    if (stickerSource(payload)) await stickerPixels(payload.sticker)
    const padded = new Uint8Array(receipt ? seenBytes(targets.length) : reactionSize(payload)).fill(
      32,
    )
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
  if (decoded.mode === 'friend') {
    if (bytes.length !== friendBytes) throw Error('Unexpected friend request size.')
    if (decoded.targets) Object.freeze(decoded.targets)
    if (decoded.epoch) Object.freeze(decoded.epoch)
  }
  if (decoded.mode === 'reaction') {
    if (bytes.length !== reactionSize(decoded)) throw Error('Unexpected reaction size.')
    if (stickerSource(decoded)) Object.freeze(decoded.sticker)
  }
  if (decoded.mode === 'seen') {
    if (bytes.length !== seenBytes(decoded.targets.length)) throw Error('Unexpected receipt size.')
    Object.freeze(decoded.targets)
  }
  if (decoded.file) Object.freeze(decoded.file)
  return Object.freeze(decoded)
}
// Pass only authenticated controls opened for this viewer. Resolve image
// references after the merge, including when a reuse arrived before the image.
export function messageReactions(net, viewer, controls) {
  const changes = new Map(),
    resets = new Map(),
    reactions = new Map(),
    palettes = new Map()
  const newer = (a, b) => !b || a.time > b.time || (a.time === b.time && a.id > b.id)
  for (const [key, value] of controls) {
    if (value?.mode !== 'reaction') continue
    const e = net.events.get(key)
    if (e?.body.type !== 'mail') continue
    const { members } = e.body
    if (
      !members.includes(viewer) ||
      !net.canConverse(members) ||
      !conversationTarget(net, members, key) ||
      controls.get(value.target) ||
      !conversationTarget(net, members, value.target)
    )
      continue
    const who = value.target + '.' + e.author
    if (value.active === undefined) {
      if (newer(e, resets.get(who))) resets.set(who, e)
      if (!value.emoji) continue
    }
    const source = value.sticker && (stickerSource(value) ? key : value.sticker)
    if (
      source &&
      (!conversationTarget(net, members, source) ||
        controls.get(source)?.mode !== 'reaction' ||
        !stickerSource(controls.get(source)))
    )
      continue
    const choice = source ? 's:' + source : 'e:' + value.emoji
    const index = who + '.' + choice
    if (newer(e, changes.get(index)?.e)) changes.set(index, { e, who, choice, source, value })
  }
  for (const { e, who, choice, source, value } of changes.values()) {
    const reset = resets.get(who)
    if (value.active === false || (reset && newer(reset, e))) continue
    const groups = reactions.get(value.target) ?? new Map()
    const group = groups.get(choice) ?? {
      choice,
      emoji: value.emoji,
      source,
      image: source && controls.get(source).sticker,
      authors: new Set(),
    }
    group.authors.add(e.author)
    groups.set(choice, group)
    reactions.set(value.target, groups)
    if (source || !reactionChoices.includes(value.emoji)) {
      const room = e.body.members.join('.')
      const palette = palettes.get(room) ?? new Map()
      if (newer(e, palette.get(choice)?.event)) palette.set(choice, { group, event: e })
      palettes.set(room, palette)
    }
  }
  return { reactions, palettes }
}

// Supply only controls authenticated by openMail for this viewer. Resolve
// by request ID after the merge, so a delayed acceptance cannot undo an end.
export function friendships(net, viewer, controls) {
  const requests = new Map(),
    responses = [],
    result = new Map()
  for (const [key, value] of controls) {
    if (value?.mode !== 'friend') continue
    const e = net.events.get(key)
    if (e?.body.type !== 'mail') continue
    const pair = e.body.members
    if (pair.length !== 2 || !pair.includes(viewer) || !conversationTarget(net, pair, key)) continue
    const peer = pair.find((id) => id !== viewer)
    if (value.action === 'ask') {
      if (value.epoch.join() === net.epoch(...pair).join() && net.canConverse(pair))
        requests.set(key, { peer, author: e.author })
    } else responses.push({ peer, author: e.author, value })
  }
  for (const { peer, author, value } of responses) {
    if (value.action === 'end') {
      for (const id of value.targets) if (requests.get(id)?.peer === peer) requests.delete(id)
    } else {
      const request = requests.get(value.target)
      if (request?.peer === peer && request.author !== author) request.accepted = true
    }
  }
  for (const id of [...requests.keys()].sort()) {
    const { peer, author, accepted } = requests.get(id)
    const state = result.get(peer) ?? { accepted: false, incoming: [], outgoing: [] }
    state.accepted ||= !!accepted
    state[author === viewer ? 'outgoing' : 'incoming'].push(id)
    result.set(peer, state)
  }
  return result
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
