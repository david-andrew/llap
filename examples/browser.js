// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { challenge } from '../protocol/membership.js'
import { requestProof } from '../protocol/approval.js'
import { Network } from '../protocol/network.js'
import { unpack } from '../protocol/transfer.js'
import { maxBundleBytes } from '../protocol/codec.js'

const get = (id) => document.getElementById(id)
const result = get('result'),
  root = get('root'),
  button = get('request'),
  history = get('history'),
  provider = get('provider')
const code = (id) => Object.assign(document.createElement('code'), { textContent: id })
let graph
if (location.protocol !== 'https:') result.textContent = 'Open this example over HTTPS to try it.'
else button.disabled = false

history.onchange = async () => {
  const file = history.files[0]
  graph = null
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
  } catch (e) {
    root.textContent = e.message
  } finally {
    history.disabled = false
    button.disabled = location.protocol !== 'https:'
  }
}

button.onclick = async () => {
  button.disabled = history.disabled = provider.disabled = true
  try {
    const check = challenge(location.origin)
    result.textContent = 'Waiting for your approval…'
    const proof = await requestProof(provider.value.trim(), check.request)
    const { id, connected, hops } = await check.check(
      proof,
      graph?.net ?? new Network(),
      graph?.sender,
    )
    result.replaceChildren('Signature verified.', code(id))
    if (graph)
      result.append(
        connected
          ? hops === 0
            ? 'This is the starting profile.'
            : hops + ' ' + (hops === 1 ? 'link' : 'links') + ' from your starting profile.'
          : 'No path in this copy.',
      )
    else result.append('No network file selected. Only key control was checked.')
  } catch (e) {
    result.textContent = e.name === 'AbortError' ? 'No proof shared.' : e.message
  } finally {
    button.disabled = history.disabled = provider.disabled = false
  }
}
