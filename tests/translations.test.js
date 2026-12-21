// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Network } from '../protocol/network.js'
import { identity, encrypt } from '../protocol/events.js'
import {
  translation,
  translations,
  requestTranslation,
  thankTranslator,
  languageTag,
} from '../protocol/translations.js'
import { consensus, discussions, response } from '../protocol/consensus.js'

async function practice() {
  const net = new Network()
  const keys = await Promise.all(Array.from({ length: 5 }, () => identity()))
  const id = (i) => keys[i].id
  const send = async (i, body) => net.ingest(await net.make(keys[i], body))
  const add = (i, body) => send(i, translation.event(body))
  for (const [i, k] of keys.entries()) {
    await send(i, { type: 'profile', name: 'Friend ' + i, bio: '', box: k.box })
    if (i && i < 4) {
      await send(0, { type: 'meet', to: k.id, epoch: [] })
      await send(i, { type: 'meet', to: id(0), epoch: [] })
    }
  }
  const post = await send(0, { type: 'post', text: 'Open late on Friday.', topic: '', place: '' })
  const version = {
    type: 'version',
    target: post.id,
    language: 'fr',
    text: 'Ouvert tard le vendredi.',
  }
  const view = (i = 0) => translations(net, id(i))
  return { keys, net, id, send, add, view, post, version }
}
test('language tags preserve script and region without conflating distinct audiences', () => {
  assert.equal(languageTag(' PT-br '), 'pt-BR')
  assert.equal(languageTag('zh-hant'), 'zh-Hant')
  assert.equal(languageTag('es-419'), 'es-419')
  assert.equal(languageTag('de-CH-1901'), 'de-CH-1901')
  assert.equal(languageTag('sw'), 'sw')
  for (const s of ['English', 'World ', 'fr_FR', 'en-u-nu-latn', '', 42])
    assert.throws(() => languageTag(s))
})
test('a request is a reversible expression of demand for one language and one signed original', async () => {
  const { send, add, id, post, view, version } = await practice()
  const toggle = (i, lang) => send(i, requestTranslation(view(i).group(post.id, lang), id(i)))
  await toggle(1, 'fr')
  await toggle(2, 'fr')
  await toggle(3, 'fr-CA')
  await add(4, { type: 'request', target: post.id, language: 'fr', active: true, revision: 5 })
  assert.deepEqual(
    view().requested.map((g) => [g.language, g.requesters.size]),
    [
      ['fr', 2],
      ['fr-CA', 1],
    ],
  )
  await toggle(2, 'fr')
  await add(2, { type: 'request', target: post.id, language: 'fr', active: true, revision: 1 })
  await add(3, version)
  assert.deepEqual([...view().group(post.id, 'fr').requesters], [id(1)])
  await toggle(1, 'fr')
  assert.equal(view().requested.length, 1)
  assert.equal(view().index.get(post.id).get('fr').versions.length, 1)
})
test('versions compete on ad hoc axes with credit counted once per work, outside profiles excluded', async () => {
  const { send, add, id, view, net, post, version } = await practice()
  const first = await add(1, version)
  const second = await add(2, {
    ...version,
    note: 'More informal',
    text: 'Le vendredi on ferme tard.',
  })
  const third = await add(1, { ...version, note: 'Alternate phrasing' })
  await add(4, version)
  const axis = await send(
    3,
    consensus.event({ type: 'axis', text: 'Sounds natural in Québec', target: first.id }),
  )
  await send(3, response(discussions(net, id(3)).points.get(axis.id), id(3), 'agree'))
  const review = view().versions.get(first.id)
  assert.equal(review.axes.length, 1)
  assert.equal(review.axes[0].stances.size, 1)
  assert.equal(view().versions.get(second.id).axes.length, 0)
  assert.equal(view().versions.size, 3)
  assert.throws(() => thankTranslator(review, id(1)))
  const thank = (i, e) => send(i, thankTranslator(view(i).versions.get(e.id), id(i)))
  await thank(2, first)
  await thank(2, third)
  await thank(3, first)
  assert.equal(view().credits.get(id(1)).size, 1)
  await thank(2, first)
  assert.deepEqual([...view().versions.get(first.id).thanks], [id(3)])
  await add(3, { type: 'withdraw', version: first.id })
  assert.equal(view().versions.size, 3)
  await add(1, { type: 'withdraw', version: first.id })
  assert.equal(view().versions.size, 2)
  await thank(2, third)
  assert.equal(view().credits.size, 0)
  assert.equal(translations(net, id(0), { hidden: new Set([post.id]) }).versions.size, 0)
  assert.equal(translations(net, id(0), { muted: new Set([id(2)]) }).versions.size, 1)
  await send(0, { type: 'cut', to: id(2), block: true })
  assert.equal(view().versions.size, 1)
})
test('translations follow available posts, replies and arguments, never a private conversation', async () => {
  const { send, add, id, keys, view, post, version } = await practice()
  const reply = await send(1, { type: 'reply', text: 'Which branch?', parent: post.id })
  const root = await send(0, consensus.event({ type: 'claim', text: 'The room is open.' }))
  const child = await send(
    3,
    consensus.event({ type: 'point', relation: 'challenge', parent: root.id, text: 'Not today.' }),
  )
  const dm = await send(1, await encrypt(keys[1], id(0), keys[0].box, 'Private note'))
  for (const e of [reply, root, child, dm]) await add(2, { ...version, target: e.id })
  assert.equal(view().versions.size, 3)
  assert.ok(!view().originals.has(dm.id))
  await send(0, { type: 'remove', parent: post.id })
  assert.equal(view().versions.size, 2)
  await send(0, consensus.event({ type: 'withdraw', point: root.id }))
  assert.equal(view().versions.size, 1)
  assert.throws(() => translation.event({ ...version, language: 'Français' }))
  assert.throws(() => translation.event({ ...version, text: 'a'.repeat(3501) }))
})
