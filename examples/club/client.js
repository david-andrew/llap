// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { requestProof } from '/protocol/approval.js'

const button = document.querySelector('#request')
const output = document.querySelector('#result')
let challenge
async function post(action, data = {}) {
  const response = await fetch('/api/' + action, {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
  if (response.status === 503) throw Error('The garden can’t check its network yet. Try later.')
  if (!response.ok) throw Error('The check ended. Allow cookies here and try again in one tab.')
  return response.json()
}
async function prepare() {
  button.disabled = true
  output.textContent = 'Getting ready…'
  try {
    challenge = await post('start')
    const { provider, minimum, days, fileUntil } = challenge
    document.querySelector('#provider').textContent =
      'You’ll choose whether to share your public ID and a one-time signature from ' +
      provider +
      '.'
    document.querySelector('#rule').textContent =
      'To see the schedule, the garden looks for ' +
      (minimum === 1 ? 'one path' : minimum + ' paths with no shared profiles in between') +
      ' to you.' +
      (days
        ? ' Each link must have been checked in the last ' +
          days +
          (days === 1 ? ' day.' : ' days.')
        : '') +
      (fileUntil
        ? ' The garden is using a saved copy until ' +
          new Date(fileUntil).toLocaleString() +
          '. It may miss later changes.'
        : '')
    button.textContent = 'Check my connection'
    output.textContent = ''
  } catch (e) {
    challenge = null
    button.textContent = 'Try again'
    output.textContent = e.message
  } finally {
    button.disabled = false
  }
}
button.onclick = async () => {
  if (!challenge || challenge.request.until <= Date.now() || challenge.fileUntil <= Date.now())
    return prepare()
  button.disabled = true
  const { provider, request } = challenge
  challenge = null
  output.textContent = 'Waiting for your approval…'
  let proof
  try {
    proof = await requestProof(provider, request)
    output.textContent = 'Checking the garden’s network…'
    const result = await post('check', proof)
    output.textContent = result.allowed
      ? result.notice
      : 'The garden couldn’t find enough paths in its copy. A recent meeting may still need to reach it.'
  } catch (e) {
    if (!proof) await post('cancel').catch(() => {})
    output.textContent = e.name === 'AbortError' ? 'No proof shared.' : e.message
  } finally {
    button.textContent = 'Start another check'
    button.disabled = false
  }
}
window.addEventListener('pagehide', () => {
  challenge = null
  output.textContent = ''
})
window.addEventListener('pageshow', (e) => {
  if (e.persisted) void prepare()
})
void prepare()
