// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { identity, hash, utf, canon, encode, decode } from './events.js'
import { label, signed, validate } from './statement.js'
import { id, instant, matches, literal, signature, envelope, string } from './fields.js'
import { maxBundleBytes, parseJson } from './codec.js'
import { canSign, currentDevice, grantDevice } from './devices.js'
import { fingerprint } from './words.js'
import { pack, transferText, readTransferText, merge } from './transfer.js'
import { sealEnvelope, unseal } from './envelope.js'

export const devicePrefix = 'llap:device:1:'
export const deviceFilePrefix = 'llap:private:1:'
export const maxDeviceFile = 36 * 1024 * 1024
const windowMs = 10 * 60_000
const codeFields = { v: literal(1), key: id, box: id, nonce: id, until: instant, sig: signature }
const packetFields = {
  v: literal(1),
  owner: id,
  signer: id,
  from: id,
  to: id,
  request: (v) => v === null || id(v),
  box: envelope(maxBundleBytes, 1),
  sig: signature,
}
function current(request) {
  const remaining = request.until - Date.now()
  if (remaining <= 0 || remaining > windowMs + 60_000)
    throw Error('The device request expired or the clocks differ. Start again on the new device.')
}
export async function startPairing() {
  const me = await identity()
  const request = await signed('device', me, {
    v: 1,
    key: me.id,
    box: me.box,
    nonce: encode(crypto.getRandomValues(new Uint8Array(32))),
    until: Date.now() + windowMs,
  })
  const code = devicePrefix + encode(utf(canon(request)))
  return { me, code, ...(await inspectDevice(code)) }
}

export async function inspectDevice(code) {
  if (typeof code !== 'string' || code.length > 2048 || !code.startsWith(devicePrefix))
    throw Error('Use the device request from your own new device.')
  const request = parseJson(decode(code.slice(devicePrefix.length)), 1600)
  if (!matches(request, codeFields)) throw Error('Incomplete device request.')
  await validate('device', request.key, request)
  current(request)
  const digest = await hash(label('device.compare', request))
  return { request: Object.freeze(request), hash: encode(digest), print: fingerprint(digest), code }
}
export function grantFor(invite) {
  current(invite.request)
  return grantDevice(invite.request.key, invite.request.box)
}
async function approval(header) {
  return fingerprint(await hash(label('device.confirm', header)))
}
function address(net, owner, slot) {
  if (owner === slot) return { box: net.people.get(owner)?.box, signer: owner }
  const d = net.devices.get(slot)
  if (!d || !currentDevice(net, owner, d.key, slot)) throw Error('This device is no longer active.')
  return { box: d.box, signer: d.key }
}
const slotOf = (me) => me.grant ?? me.id
function checkBoth(net, me, header) {
  if (
    !canSign(net, me) ||
    !net.people.has(header.owner) ||
    header.owner !== me.id ||
    address(net, header.owner, header.from).signer !== header.signer ||
    header.from === header.to
  )
    throw Error('This update must come from a different active device of the same profile.')
}

// applicationData is opaque to LLAP. Include only the specific state chosen
// for sync. Never include a vault, a passphrase or long-term private keys.
export async function deviceFile(net, me, to, applicationData = '', requestCode = null) {
  const view = net.copy()
  const target = address(view, me.id, to)
  const request = requestCode === null ? null : await inspectDevice(requestCode)
  if (
    request &&
    (me.device || target.signer !== request.request.key || target.box !== request.request.box)
  )
    throw Error('The new device does not match this approval.')
  const header = {
    v: 1,
    owner: me.id,
    signer: me.device ?? me.id,
    from: slotOf(me),
    to,
    request: request?.hash ?? null,
  }
  checkBoth(view, me, header)
  if (!string(maxBundleBytes)(applicationData)) throw Error('Invalid device data.')
  const history = await transferText(await pack(view, me))
  const data = utf(JSON.stringify({ history, applicationData }))
  if (data.byteLength > maxBundleBytes) throw Error('This device transfer is too large.')
  const box = await sealEnvelope({ purpose: 'device', ...header }, [[to, target.box]], data)
  const payload = await signed('private', me, { ...header, box })
  const file = deviceFilePrefix + canon(payload)
  if (file.length > maxDeviceFile) throw Error('This device transfer is too large.')
  if (request) current(request.request)
  checkBoth(net, me, header)
  address(net, me.id, to)
  return { file, print: await approval(header) }
}

async function parseFile(raw) {
  if (typeof raw !== 'string' || raw.length > maxDeviceFile || !raw.startsWith(deviceFilePrefix))
    throw Error('Open the private device update, not a public update or backup.')
  const data = parseJson(raw.slice(deviceFilePrefix.length), maxDeviceFile)
  if (!matches(data, packetFields) || data.box.keys[0].slot !== data.to)
    throw Error('Incomplete device update.')
  await validate('private', data.signer, data)
  const { box, sig, ...header } = data
  return { header, box }
}

// The return channel carries only an already issued enrollment approval.
// Recheck its signed address and the original's current grant before delivery.
export async function checkDelivery(net, me, to, code, raw) {
  const invite = await inspectDevice(code)
  const { header } = await parseFile(raw)
  if (
    me.device ||
    header.request !== invite.hash ||
    header.owner !== me.id ||
    header.signer !== me.id ||
    header.from !== me.id ||
    header.to !== to
  )
    throw Error('Choose the approval for this device request.')
  checkBoth(net, me, header)
  const live = address(net, me.id, to)
  if (live.signer !== invite.request.key || live.box !== invite.request.box)
    throw Error('The approval belongs to a different device.')
  current(invite.request)
  return invite
}
async function openFile(header, box, me) {
  if (me.id !== header.owner || slotOf(me) !== header.to)
    throw Error('This update is for another device.')
  const plain = await unseal({ purpose: 'device', ...header }, box, me)
  const payload = parseJson(plain, maxBundleBytes)
  if (
    !matches(payload, {
      history: string(maxBundleBytes, true),
      applicationData: string(maxBundleBytes),
    })
  )
    throw Error('Missing device history.')
  const packet = await readTransferText(payload.history)
  if (packet.sender !== me.id || (packet.grant ?? packet.sender) !== header.from)
    throw Error('The signed history does not match this device.')
  checkBoth(packet.net, me, header)
  return { net: packet.net, applicationData: payload.applicationData, from: header.from }
}

export async function inspectApproval(raw, pending) {
  if (pending.consumed) throw Error('This request was already used.')
  const { header, box } = await parseFile(raw)
  const checked = await inspectDevice(pending.code)
  if (
    checked.hash !== header.request ||
    header.from !== header.owner ||
    header.signer !== header.owner ||
    pending.me.id !== checked.request.key ||
    pending.me.box !== checked.request.box
  )
    throw Error('This approval does not match your current request.')
  const me = Object.freeze({
    ...pending.me,
    id: header.owner,
    device: pending.me.id,
    grant: header.to,
  })
  const message = await openFile(header, box, me)
  current(checked.request)
  return {
    ...message,
    me,
    print: await approval(header),
    confirm() {
      if (pending.consumed) throw Error('This request was already used.')
      current(checked.request)
      pending.consumed = true
    },
  }
}

export async function receiveDeviceFile(raw, net, me) {
  const { header, box } = await parseFile(raw)
  if (header.request !== null)
    throw Error('This is an enrollment approval. Use a fresh device update.')
  checkBoth(net, me, header)
  const message = await openFile(header, box, me)
  const { next, records } = await merge(net, message.net)
  checkBoth(next, me, header)
  // A client may need to distinguish what the sender included (for example,
  // a lock request) from concurrent records already on the receiving device.
  return {
    source: message.net,
    next,
    records,
    from: message.from,
    applicationData: message.applicationData,
  }
}
