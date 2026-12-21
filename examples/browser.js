// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { challenge } from '../protocol/membership.js'
import { connectionCheck } from '../protocol/connection.js'
import { requestProof } from '../protocol/approval.js'
import { Network } from '../protocol/network.js'
import { unpack } from '../protocol/transfer.js'
import { maxBundleBytes } from '../protocol/codec.js'

const get = (id) => document.getElementById(id)
const result = get('result'),
  root = get('root'),
  button = get('request'),
  history = get('history'),
  rules = get('rules'),
  provider = get('provider')
const code = (id) => Object.assign(document.createElement('code'), { textContent: id })
let graph
if (location.protocol !== 'https:') result.textContent = 'Open this example over HTTPS to try it.'
else button.disabled = false

history.onchange = async () => {
  const file = history.files[0]
  graph = null
  rules.hidden = true
  result.textContent = ''
  if (!file) {
    root.textContent = ''
    return
  }
  history.disabled = button.disabled = true
  try {
    if (file.size > maxBundleBytes) throw Error('Choose a signed update of at most 24 MiB.')
    graph = await unpack(new Uint8Array(await file.arrayBuffer()))
    const { net, sender } = graph
    root.replaceChildren('Starting at ' + net.people.get(sender).name, code(sender))
    rules.hidden = false
  } catch (e) {
    root.textContent = e.message
  } finally {
    history.disabled = false
    button.disabled = location.protocol !== 'https:'
  }
}

rules.onchange = provider.oninput = () => result.replaceChildren()
button.onclick = async () => {
  button.disabled = history.disabled = provider.disabled = rules.disabled = true
  try {
    const check = graph
      ? connectionCheck(location.origin, {
          root: graph.sender,
          minimum: Number(get('minimum').value),
          days: Number(get('days').value) || null,
        })
      : challenge(location.origin)
    result.textContent = 'Waiting for your approval…'
    const proof = await requestProof(provider.value.trim(), check.request)
    const { id, hops, reason } = await check.check(proof, graph?.net ?? new Network())
    result.replaceChildren('Signature verified.', code(id))
    if (!graph) return result.append('No network file selected. Only key control was checked.')
    if (hops)
      result.append(hops + ' ' + (hops === 1 ? 'link' : 'links') + ' from your starting profile. ')
    result.append(
      {
        root: 'The starting profile cannot vouch for itself.',
        outside: 'No path in this copy.',
        older: 'Every path includes an older link.',
        shared: 'Too few separate paths meet your rule.',
        'meets-policy': 'Meets your rule.',
      }[reason],
    )
  } catch (e) {
    result.textContent = e.name === 'AbortError' ? 'No proof shared.' : e.message
  } finally {
    button.disabled = history.disabled = provider.disabled = rules.disabled = false
  }
}
