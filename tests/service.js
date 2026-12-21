// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { identity } from '../protocol/events.js'
import { relay } from '../protocol/relay.js'
import { RelayAccess } from '../protocol/relay-access.js'

const local = 'http://127.0.0.1'
const allow = (who, name = 'Person') => ({ type: 'profile', name, box: who.box, bio: '' })
export async function service(t, setup, settings = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'llap-service-'))
  const file = join(dir, 'history.sqlite')
  let r
  const requests = []
  const server = createServer((req, res) => {
    requests.push([req.method, req.url])
    return r.handle(req, res)
  })
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    r?.close()
    await rm(dir, { force: true, recursive: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = local + ':' + server.address().port
  if (setup) await setup({ dir, file, base })
  const start = async () => {
    r = await relay(file, { ...settings, accessOrigin: base })
  }
  await start()
  async function publish(access, me, body) {
    const wire = await r.net.make(me, body)
    return access.request(base + '/v1/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(wire),
    })
  }
  async function fresh(invitation = r.access.issue(), me = identity()) {
    me = await me
    const access = new RelayAccess(base, me)
    await access.connect(invitation)
    const response = await publish(access, me, allow(me))
    assert.equal(response.status, 200)
    return { access, me }
  }
  return {
    get r() {
      return r
    },
    base,
    dir,
    file,
    requests,
    publish,
    fresh,
    async restart() {
      r.close()
      r = null
      await start()
    },
  }
}
