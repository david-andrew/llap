// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { canon, utf, encode, decode, hash } from './events.js'
import { literal, matches, id, instant, signature } from './fields.js'
import { parseJson, readResponse } from './codec.js'
import { storageDays, storedCipher } from './media.js'
import { alertCommand, alertStatus, readAlerts } from './alerts.js'

// An invitation grants access to one service. It is never a graph event.
export const invitationPrefix = 'llap:join:1:'
// A short-lived hint for two screens on the same service. Never use a
// receipt to select a person, sign a record or grant access.
export const scanPrefix = 'llap:scan:1:'
export function scanCode(slot, nonce) {
  if (!id(slot) || !id(nonce)) throw Error('Check the meeting code.')
  return scanPrefix + slot + ':' + nonce
}
export function readScanCode(value) {
  if (typeof value !== 'string' || value.length !== scanPrefix.length + 87) return
  const [slot, nonce] = value.slice(scanPrefix.length).split(':')
  if (id(slot) && id(nonce) && value === scanCode(slot, nonce)) return { slot, nonce }
}
export async function scanTag(nonce) {
  if (!id(nonce)) throw Error('Check the meeting code.')
  return encode(await hash('llap.scan.v1\n' + nonce))
}
export const lifetime = 24 * 60 * 60 * 1000
export const accessOrigin = (value) => {
  if (typeof value !== 'string' || value.length > 240) return false
  try {
    const url = new URL(value)
    return (
      url.origin === value &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
    )
  } catch {
    return false
  }
}
const invitationShape = { origin: accessOrigin, code: id, until: instant }
function checkInvitation(data) {
  if (!matches(data, invitationShape)) throw Error('Open the complete invitation from your friend.')
  if (data.until <= Date.now())
    throw Error('This invitation expired. Ask your friend for a new one.')
  return Object.freeze(data)
}

export function invitationText(data) {
  const { origin, code, until } = checkInvitation({ ...data })
  return invitationPrefix + encode(utf(origin)) + ':' + code + ':' + until
}
export function readRelayInvitation(value) {
  let data
  try {
    if (typeof value !== 'string' || value.length > 512 || !value.startsWith(invitationPrefix))
      throw Error()
    const [address, code, expires, ...rest] = value.slice(invitationPrefix.length).split(':')
    const origin = new TextDecoder('utf-8', { fatal: true }).decode(decode(address))
    if (rest.length || encode(utf(origin)) !== address || !/^[1-9][0-9]{0,15}$/.test(expires))
      throw Error()
    data = { origin, code, until: Number(expires) }
  } catch {
    throw Error('Open the complete invitation from your friend.')
  }
  return checkInvitation(data)
}
const question = { origin: accessOrigin, nonce: id, until: instant }
const validQuestion = (q, service) =>
  matches(q, question) &&
  q.origin === service &&
  q.until > Date.now() &&
  q.until <= Date.now() + 4 * 60_000
const message = (data) => utf('llap.relay.access.v1\n' + canon(data))
const optionalId = (v) => v === null || id(v)
const invalid = () =>
  new Error('Couldn’t confirm access. Check the service address and the time on this device.')
export async function answerRelay(me, service, question, code = null) {
  const data = { request: structuredClone(question), owner: me.id, grant: me.grant ?? null, code }
  if (
    !validQuestion(data.request, service) ||
    !id(data.owner) ||
    !optionalId(data.grant) ||
    !optionalId(code) ||
    (code && data.grant)
  )
    throw invalid()
  const key = await crypto.subtle.importKey('pkcs8', decode(me.signKey), 'Ed25519', false, ['sign'])
  return {
    ...data,
    sig: encode(new Uint8Array(await crypto.subtle.sign('Ed25519', key, message(data)))),
  }
}

// Supply the key from the service's current verified history for a grant.
// The server must consume the expected nonce and recheck access after awaits.
export async function checkRelayAnswer(proof, expected, key) {
  if (
    !matches(proof, {
      request: (v) => validQuestion(v, expected?.origin),
      owner: id,
      grant: optionalId,
      code: optionalId,
      sig: signature,
    }) ||
    canon(proof.request) !== canon(expected) ||
    !id(key) ||
    (!proof.grant && proof.owner !== key) ||
    (proof.grant && proof.code)
  )
    throw invalid()
  const { sig, ...data } = proof
  const pub = await crypto.subtle.importKey('raw', decode(key), 'Ed25519', false, ['verify'])
  if (
    !(await crypto.subtle.verify('Ed25519', pub, decode(sig), message(data))) ||
    expected.until <= Date.now()
  )
    throw invalid()
}
export class RelayDenied extends Error {}
const unavailable = () =>
  new RelayDenied(
    'Access is unavailable. Check your invitation or contact the person who runs this relay.',
  )
const sameOrigin = {
  redirect: 'error',
  credentials: 'omit',
  cache: 'no-store',
  referrerPolicy: 'no-referrer',
}
const boolean = (v) => typeof v === 'boolean'
function post(data) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }
}
async function body(response) {
  if ([401, 403].includes(response.status)) {
    void response.body?.cancel().catch(() => {})
    throw unavailable()
  }
  return readResponse(response, 4096)
}

// Advisory only. A service can be over a lowered limit, report stale numbers
// or omit the extension. Never let this affect record or access checks.
const positive = (x) => Number.isSafeInteger(x) && x > 0
function estimate(text, fields) {
  if (typeof text !== 'string' || text.length > 512) return
  try {
    const space = parseJson(text, 512)
    if (matches(space, { bytes: instant, byteLimit: positive, ...fields }))
      return Object.freeze(space)
  } catch {
    // An unreadable header means no estimate.
  }
}
export const readRelaySpace = (text) => estimate(text, { records: instant, recordLimit: positive })
export const readRelayMedia = (text) => estimate(text, { days: storageDays })

// A service can describe delays and name a volunteer. It cannot insert
// copy, links, arbitrary commands or a new contact into the user's graph.
export function readServiceStatus(text) {
  if (typeof text !== 'string' || text.length > 224) return
  try {
    const state = parseJson(text, 224)
    if (
      matches(
        state,
        {
          v: literal(1),
          level: (v) => ['normal', 'busy', 'light', 'chat', 'safety'].includes(v),
          reason: (v) =>
            [null, 'disk', 'memory', 'slow', 'traffic', 'history', 'storage'].includes(v),
          lasting: boolean,
          recovering: boolean,
          days: (v) => v === null || (instant(v) && v <= 30),
          contact: optionalId,
        },
        { incident: (v) => typeof v === 'string' && /^[0-9a-f]{16}$/.test(v), seen: boolean },
      ) &&
      Object.hasOwn(state, 'seen') === Object.hasOwn(state, 'incident') &&
      (!state.incident || !!state.contact) &&
      (state.level === 'normal') === (state.reason === null) &&
      (state.level !== 'normal' || (!state.lasting && !state.recovering))
    )
      return Object.freeze(state)
  } catch {
    // Optional and advisory. Ignore unknown or malformed status reports.
  }
}

export class MediaUnavailable extends Error {}

// Only a busy history read is eligible for automatic retries. A write
// with a lost receipt must be reconciled with the signed log instead.
function pause(signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', stop)
        resolve()
      },
      1000 + Math.random() * 500,
    )
    function stop() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', stop, { once: true })
  })
}

// Short-lived bearer credentials are memory-only. Use a new access object per
// unlocked profile and origin. Never sign because an unknown URL returned 401.
export class RelayAccess {
  #origin
  #me
  #session
  #renewAt = 0
  #pending
  #space
  #media
  #alerts
  #service
  #scanHints = false
  #scans = new Map()
  #serviceVersion = 0
  #observers = new Set()
  #alertVersion = 0
  #lifetime = new AbortController()
  constructor(origin, me) {
    if (!accessOrigin(origin)) throw Error('Choose a secure relay address.')
    this.#origin = origin
    this.#me = me
  }
  get origin() {
    return this.#origin
  }
  get canInvite() {
    return this.#session?.canInvite === true
  }
  get space() {
    if (!this.#lifetime.signal.aborted) return this.#space
  }
  get media() {
    if (!this.#lifetime.signal.aborted) return this.#media
  }
  get alerts() {
    if (!this.#lifetime.signal.aborted) return this.#alerts
  }
  get scanHints() {
    return this.#scanHints && !this.#lifetime.signal.aborted
  }
  watchScan(nonce, receive, signal) {
    if (!this.scanHints || !id(nonce) || typeof receive !== 'function' || this.#scans.has(nonce))
      throw unavailable()
    signal.throwIfAborted()
    this.#scans.set(nonce, receive)
    signal.addEventListener('abort', () => this.#scans.delete(nonce), { once: true })
  }
  async reportScan({ slot, nonce }, mine, signal) {
    if (!this.scanHints || !id(slot) || !id(nonce)) throw unavailable()
    const result = await this.request(this.#origin + '/v1/scans', {
      ...post({ slot, nonce, tag: await scanTag(mine) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    })
    void result.body?.cancel().catch(() => {})
    if (result.status !== 204) throw Error('Couldn’t send the scan check.')
  }
  get service() {
    if (!this.#lifetime.signal.aborted) return this.#service
  }
  #observe(value) {
    const next = readServiceStatus(value)
    if (this.#lifetime.signal.aborted || (!next && value !== null)) return
    if (JSON.stringify(next) === JSON.stringify(this.#service)) return
    this.#service = next
    this.#serviceVersion++
    for (const notify of this.#observers) notify(next)
  }
  async #login(code, signal) {
    const init = { ...sameOrigin, signal }
    const q = await body(
      await fetch(this.#origin + '/v1/access/challenge', { ...init, ...post({}) }),
    )
    const proof = await answerRelay(this.#me, this.#origin, q, code)
    const result = await body(
      await fetch(this.#origin + '/v1/access/session', { ...init, ...post(proof) }),
    )
    signal.throwIfAborted()
    const now = Date.now()
    if (
      !matches(result, { token: id, until: instant, canInvite: boolean }) ||
      result.until <= now + 1000 ||
      result.until > now + 20 * 60_000
    )
      throw unavailable()
    this.#session = result
    // Leave room for a small clock difference and reconnect before the
    // service ends the count stream. The service still enforces its expiry.
    this.#renewAt = now + Math.floor((result.until - now) * 0.85)
  }
  async connect(invitation = null, signal) {
    this.#lifetime.signal.throwIfAborted()
    signal?.throwIfAborted()
    if (invitation !== null && checkInvitation({ ...invitation }).origin !== this.#origin)
      throw unavailable()
    if (invitation && (this.#pending || this.#session))
      throw Error('Open this invitation in a new relay connection.')
    if (this.#session && this.#renewAt > Date.now()) return
    if (!this.#pending) {
      const signals = [this.#lifetime.signal, AbortSignal.timeout(15_000)]
      if (signal) signals.push(signal)
      this.#pending = this.#login(invitation?.code ?? null, AbortSignal.any(signals)).finally(
        () => {
          this.#pending = undefined
        },
      )
    }
    await this.#pending
    this.#lifetime.signal.throwIfAborted()
    signal?.throwIfAborted()
  }
  request = async (url, init = {}) => {
    const destination = new URL(url)
    if (
      destination.origin !== this.#origin ||
      destination.username ||
      destination.password ||
      destination.hash ||
      ![
        '/v1/events',
        '/v1/updates',
        '/v1/invitations',
        '/v1/contact',
        '/v1/media',
        '/v1/media/read',
        '/v1/alerts',
        '/v1/scans',
      ].includes(destination.pathname)
    )
      throw unavailable()
    const signals = [this.#lifetime.signal]
    if (init.signal) signals.push(init.signal)
    const signal = AbortSignal.any(signals)
    let busy = 0,
      renewals = 0
    while (renewals < 2) {
      await this.connect(null, signal)
      const current = this.#session
      const headers = new Headers(init.headers)
      headers.set('Authorization', 'Bearer ' + current.token)
      const version = this.#alertVersion
      const serviceVersion = this.#serviceVersion
      const result = await fetch(destination, { ...init, ...sameOrigin, headers, signal })
      if (
        result.ok &&
        serviceVersion === this.#serviceVersion &&
        (destination.pathname === '/v1/contact' || (init.method ?? 'GET') === 'GET')
      )
        this.#observe(result.headers.get('LLAP-Service'))
      if (result.ok && destination.pathname === '/v1/events' && (init.method ?? 'GET') === 'GET') {
        this.#space = readRelaySpace(result.headers.get('LLAP-Space'))
        this.#scanHints = result.headers.get('LLAP-Scans') === '1'
        this.#media = readRelayMedia(result.headers.get('LLAP-Media'))
        if (version === this.#alertVersion)
          this.#alerts = readAlerts(result.headers.get('LLAP-Alerts'))
      }
      if (
        result.status === 503 &&
        destination.pathname === '/v1/events' &&
        (init.method ?? 'GET') === 'GET' &&
        result.headers.get('Retry-After') === '1' &&
        busy++ < 2
      ) {
        void result.body?.cancel().catch(() => {})
        await pause(signal)
        continue
      }
      if (result.status !== 401) return result
      renewals++
      void result.body?.cancel().catch(() => {})
      if (current === this.#session) this.#session = undefined
    }
    throw unavailable()
  }
  async editAlerts(command, signal) {
    const update = structuredClone(command)
    if (!alertCommand(update)) throw Error('Check your conversation and alert settings.')
    const signals = [AbortSignal.timeout(15000)]
    if (signal) signals.push(signal)
    const result = await body(
      await this.request(this.#origin + '/v1/alerts', {
        ...post(update),
        signal: AbortSignal.any(signals),
      }),
    )
    const next = alertStatus(result)
    if (!next || (update.action === 'watch' && update.key !== next.key)) throw unavailable()
    this.#alertVersion++
    return (this.#alerts = next)
  }
  async readMedia(event, signal) {
    if (!id(event)) throw Error('Choose a message with a file.')
    const signals = [AbortSignal.timeout(15_000)]
    if (signal) signals.push(signal)
    const result = await this.request(this.#origin + '/v1/media/read', {
      ...post({ id: event }),
      signal: AbortSignal.any(signals),
    })
    if (!result.ok) {
      void result.body?.cancel().catch(() => {})
      if (result.status === 404)
        throw new MediaUnavailable('This file is unavailable. It may have expired.')
      throw Error('Couldn’t load the file. Check the connection and try again.')
    }
    const payload = await readResponse(result, 240 * 1024)
    if (!matches(payload, { cipher: storedCipher })) throw Error('Unexpected file response.')
    return payload.cipher
  }
  async invite(signal) {
    const signals = [AbortSignal.timeout(15000)]
    if (signal) signals.push(signal)
    const result = await body(
      await this.request(this.#origin + '/v1/invitations', {
        ...post({}),
        signal: AbortSignal.any(signals),
      }),
    )
    if (result?.origin !== this.#origin) throw unavailable()
    return checkInvitation(result)
  }
  async setContact(listed, signal) {
    if (!this.canInvite || typeof listed !== 'boolean') throw unavailable()
    const signals = [AbortSignal.timeout(15000)]
    if (signal) signals.push(signal)
    const value = await body(
      await this.request(this.#origin + '/v1/contact', {
        ...post({ listed }),
        signal: AbortSignal.any(signals),
      }),
    )
    if (!matches(value, { contact: optionalId }) || listed !== (value.contact === this.#me?.id))
      throw unavailable()
    return value.contact
  }
  async acknowledge(incident, signal) {
    if (
      !this.canInvite ||
      !incident ||
      incident !== this.service?.incident ||
      this.service.contact !== this.#me?.id
    )
      throw unavailable()
    const signals = [AbortSignal.timeout(15000)]
    if (signal) signals.push(signal)
    const value = await body(
      await this.request(this.#origin + '/v1/contact', {
        ...post({ seen: incident }),
        signal: AbortSignal.any(signals),
      }),
    )
    if (!matches(value, { seen: literal(true) })) throw unavailable()
  }
  // EventSource accepts no Authorization header. Read just the bounded
  // count frames and optional notices with fetch instead. Counts are wakeups,
  // never evidence that a record is authentic or that a message arrived.
  watch(changed, paused, serviceChanged) {
    const stop = new AbortController()
    const signal = AbortSignal.any([this.#lifetime.signal, stop.signal])
    if (serviceChanged && !signal.aborted) {
      this.#observers.add(serviceChanged)
      signal.addEventListener('abort', () => this.#observers.delete(serviceChanged), { once: true })
    }
    let retry,
      reconnect,
      backoff = 1000
    async function run(access) {
      retry = undefined
      const attempt = new AbortController()
      const timeout = () => attempt.abort()
      let timer = setTimeout(timeout, 20_000),
        renewal,
        rotating = false,
        reader
      try {
        const response = await access.request(access.origin + '/v1/updates', {
          signal: AbortSignal.any([signal, attempt.signal]),
        })
        if (
          !response.ok ||
          response.headers.get('content-type')?.split(';')[0] !== 'text/event-stream' ||
          !response.body
        )
          throw Error('Live updates are unavailable.')
        reader = response.body.getReader()
        const rotate = () => {
          if (signal.aborted || attempt.signal.aborted) return
          rotating = true
          attempt.abort()
        }
        reconnect = rotate
        const decode = new TextDecoder('utf-8', { fatal: true })
        let buffer = ''
        for (;;) {
          clearTimeout(timer)
          timer = setTimeout(timeout, 65_000)
          const { value, done } = await reader.read()
          if (done) break
          if (value.length > 64 * 1024) throw Error('Unexpected update stream.')
          buffer += decode.decode(value, { stream: true })
          let n, latest
          while ((n = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, n).replace(/\r$/, '')
            buffer = buffer.slice(n + 1)
            if (line.length > 256) throw Error('Unexpected update stream.')
            if (!signal.aborted && line.startsWith(': llap-service '))
              access.#observe(line.slice(': llap-service '.length))
            if (!signal.aborted && line.startsWith(': llap-scan ')) {
              const [nonce, slot, tag, ...rest] = line.slice(': llap-scan '.length).split(' ')
              if (!rest.length && id(nonce) && id(slot) && id(tag))
                access.#scans.get(nonce)?.({ slot, tag })
            }
            if (!line || line.startsWith(':')) continue
            if (!/^data: ?(?:0|[1-9]\d{0,9})$/.test(line)) throw Error('Unexpected update stream.')
            latest = Number(line.slice(5))
          }
          if (buffer.length > 256) throw Error('Unexpected update stream.')
          if (latest !== undefined && !signal.aborted) {
            // The next stream starts with a fresh count. A failed replacement
            // pauses the application as usual. Don't mask a real disconnect.
            renewal ??= setTimeout(rotate, Math.max(100, access.#renewAt - Date.now()))
            backoff = 1000
            changed(latest)
          }
        }
        if (!signal.aborted && !rotating) paused()
      } catch (error) {
        if (!signal.aborted && !rotating) paused(error)
        if (error instanceof RelayDenied) backoff = 60_000
      } finally {
        reconnect = undefined
        clearTimeout(timer)
        clearTimeout(renewal)
        attempt.abort()
        if (reader) void reader.cancel().catch(() => {})
        if (!signal.aborted) {
          retry = setTimeout(() => void run(access), rotating ? 0 : backoff)
          if (!rotating) backoff = Math.min(60000, backoff * 2)
        }
      }
    }
    signal.addEventListener('abort', () => clearTimeout(retry), { once: true })
    if (!signal.aborted) void run(this)
    return {
      close: () => stop.abort(),
      // A suspended browser can resume with a stale but apparently open
      // TCP connection. Replace the stream to get a fresh server count.
      wake: () => {
        if (signal.aborted) return
        if (reconnect) reconnect()
        else if (retry !== undefined) {
          clearTimeout(retry)
          void run(this)
        }
      },
    }
  }
  close() {
    this.#lifetime.abort()
    this.#scans.clear()
    this.#session = undefined
    this.#me = undefined
  }
}
