// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { literal, matches, isRecord } from './fields.js'
import { validOrigin, readRequest, matchingProof } from './membership.js'

// A short-lived channel between a requesting site and a profile provider.
// No profile identifiers, return addresses or challenge data go in the URL.
const ready = 'llap.ready.v1',
  ask = 'llap.request.v1',
  answer = 'llap.response.v1',
  stop = 'llap.cancel.v1'
const kind = (v, type, more = {}) => matches(v, { type: literal(type), ...more })
const cancelled = () => new DOMException('The request was closed or cancelled.', 'AbortError')
const timeout = () => new Error('Verification timed out. Start a new request.')

// Invoke directly from a click. Return the proof for verification by the
// service that generated and retained the original challenge.
export async function requestProof(provider, value, { signal } = {}) {
  signal?.throwIfAborted()
  const request = readRequest(value)
  if (!validOrigin(provider) || request.origin !== window.location.origin || window !== window.top)
    throw Error('Use the original requesting site and an HTTPS profile provider.')
  const popup = window.open(
    provider + '/verify.html#' + encodeURIComponent(request.origin),
    '_blank',
    'popup,width=500,height=720',
  )
  if (!popup) throw Error('Allow the verification window or use a manual request.')
  return new Promise((resolve, reject) => {
    let sent = false
    function done(error, result) {
      clearInterval(timer)
      window.removeEventListener('message', receive)
      window.removeEventListener('pagehide', abort)
      signal?.removeEventListener('abort', abort)
      if (!popup.closed) popup.close()
      if (error) reject(error)
      else resolve(result)
    }
    function abort() {
      done(cancelled())
    }
    function receive(event) {
      if (!event.isTrusted || event.source !== popup || event.origin !== provider) return
      const data = event.data
      try {
        if (kind(data, stop)) return abort()
        if (!sent && kind(data, ready)) {
          popup.postMessage({ type: ask, request: readRequest(request) }, provider)
          sent = true
        } else if (sent && kind(data, answer, { proof: isRecord })) {
          done(null, matchingProof(readRequest(request), data.proof))
        }
      } catch (e) {
        done(e)
      }
    }
    const timer = setInterval(() => {
      if (popup.closed) abort()
      else if (Date.now() >= request.until) done(timeout())
    }, 500)
    window.addEventListener('message', receive)
    window.addEventListener('pagehide', abort, { once: true })
    signal?.addEventListener('abort', abort, { once: true })
  })
}

// Only a successful, explicit approval sends a proof. Every other outcome
// is indistinguishable to the caller. Never trust a claimed origin by itself.
export function receiveRequest() {
  const peer = window.opener
  const origin = decodeURIComponent(window.location.hash.slice(1))
  if (
    window !== window.top ||
    !peer ||
    !validOrigin(origin) ||
    !validOrigin(window.location.origin)
  )
    throw Error('Open this window from the site that requested verification.')
  window.history.replaceState(null, '', window.location.pathname)
  return new Promise((resolve, reject) => {
    const lifetime = new AbortController()
    let received = false
    let timer = setTimeout(() => cancel(timeout()), 15000)
    function finish() {
      clearTimeout(timer)
      window.removeEventListener('message', receive)
      window.removeEventListener('pagehide', cancel)
      lifetime.abort()
    }
    function cancel(reason) {
      if (lifetime.signal.aborted) return
      finish()
      peer.postMessage({ type: stop }, origin)
      if (!received) reject(reason instanceof Error ? reason : cancelled())
    }
    function receive(event) {
      if (!event.isTrusted || event.origin !== origin || event.source !== peer || received) return
      if (!kind(event.data, ask, { request: isRecord })) return
      try {
        const request = Object.freeze(readRequest(event.data.request))
        if (request.origin !== origin) throw Error('The request came from a different site.')
        received = true
        window.removeEventListener('message', receive)
        clearTimeout(timer)
        timer = setTimeout(() => cancel(timeout()), request.until - Date.now())
        resolve({
          request,
          signal: lifetime.signal,
          cancel: () => cancel(),
          respond(proof) {
            if (lifetime.signal.aborted || peer.closed) throw cancelled()
            const copy = matchingProof(readRequest(request), proof)
            finish()
            peer.postMessage({ type: answer, proof: copy }, origin)
          },
        })
      } catch (e) {
        cancel(e)
      }
    }
    window.addEventListener('message', receive)
    window.addEventListener('pagehide', cancel, { once: true })
    peer.postMessage({ type: ready }, origin)
  })
}
