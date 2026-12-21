// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { extension } from './extensions.js'
import { literal, matches, id, string } from './fields.js'
import { discussions } from './consensus.js'

// Canonical language, optional script, region and variants. Leave platform-
// specific locale extensions and preferences out of the shared identifier.
const tag = (value) =>
  typeof value === 'string' &&
  value.length <= 63 &&
  /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?(?:-(?:[0-9a-z]{5,8}|[0-9][0-9a-z]{3}))*$/.test(
    value,
  )
export function languageTag(input) {
  try {
    const [code] = Intl.getCanonicalLocales(input.trim())
    if (tag(code)) return code
  } catch {
    /* Report one usable error below. */
  }
  throw Error('Choose a language or enter a language tag such as fr, pt-BR or zh-Hant.')
}

const change = {
  active: (value) => typeof value === 'boolean',
  revision: (n) => Number.isSafeInteger(n) && n > 0,
}
export const translation = extension('llap.translations.v1', (value) => {
  if (
    matches(value, { type: literal('request'), target: id, language: tag, ...change }) ||
    matches(
      value,
      { type: literal('version'), target: id, language: tag, text: string(3500, true) },
      { note: string(240, true) },
    ) ||
    matches(value, { type: literal('thanks'), version: id, ...change }) ||
    matches(value, { type: literal('withdraw'), version: id })
  )
    return value
  throw Error('Check the language, original and translation fields.')
})
function update(map, e) {
  const prior = map.get(e.author)
  if (
    !prior ||
    e.value.revision > prior.value.revision ||
    (e.value.revision === prior.value.revision && e.id > prior.id)
  )
    map.set(e.author, e)
}
const active = (map) =>
  new Set([...map.values()].filter((e) => e.value.active).map((e) => e.author))
const newest = (a, b) => b.time - a.time || (a.id < b.id ? 1 : a.id === b.id ? 0 : -1)

// The source is always an immutable, visible public event. No translation
// operation copies a message, draft, profile or private label into a public log.
export function translations(
  net,
  viewer,
  options = {},
  debates = discussions(net, viewer, options),
) {
  const reach = net.paths(viewer)
  const visible = (e) =>
    reach.has(e.author) && !options.muted?.has(e.author) && !options.hidden?.has(e.id)
  const talk = (x, y) =>
    x === y || (!net.blocks.size && reach.has(x) && reach.has(y)) || net.canMessage(x, y)
  const originals = new Map(),
    versions = new Map(),
    groups = new Map()
  for (const e of net.activeEvents()) {
    if (!visible(e) || !talk(viewer, e.author) || net.removed.has(e.id)) continue
    const b = e.body
    if (b.type === 'post' || (b.type === 'reply' && originals.has(b.parent)))
      originals.set(e.id, {
        id: e.id,
        author: e.author,
        text: b.text,
        type: b.type,
        parent: b.parent,
      })
  }
  for (const p of debates.points.values()) {
    if (!p.withdrawn && !p.subject && ['point', 'claim'].includes(p.value.type))
      originals.set(p.id, {
        id: p.id,
        author: p.author,
        type: p.value.type,
        text: p.value.text,
        root: p.root,
      })
  }
  function group(target, language) {
    const source = originals.get(target)
    if (!source) throw Error('This original is unavailable.')
    const key = target + '/' + language
    if (!groups.has(key))
      groups.set(key, { source, language, choices: new Map(), requesters: new Set(), versions: [] })
    return groups.get(key)
  }
  const entries = translation.read(net, viewer).filter((e) => visible(e) && talk(viewer, e.author))
  const removed = new Set()
  for (const e of entries) {
    const v = e.value
    if (v.type === 'withdraw') {
      removed.add(e.author + '/' + v.version)
      continue
    }
    const source = originals.get(v.target)
    if (!source || !talk(source.author, e.author)) continue
    if (v.type === 'request') update(group(v.target, v.language).choices, e)
  }
  for (const e of entries) {
    const v = e.value
    if (v.type !== 'version' || removed.has(e.author + '/' + e.id)) continue
    const source = originals.get(v.target)
    if (!source || !talk(source.author, e.author)) continue
    const axes = (debates.attached.get(e.id) ?? []).filter(
      (a) => a.value.type === 'axis' && !a.withdrawn && talk(a.author, source.author),
    )
    const version = { ...e, source, axes, choices: new Map(), thanks: new Set() }
    versions.set(e.id, version)
    group(v.target, v.language).versions.push(version)
  }
  for (const e of entries) {
    if (e.value.type !== 'thanks') continue
    const version = versions.get(e.value.version)
    if (
      !version ||
      e.author === version.author ||
      !talk(version.author, e.author) ||
      !talk(version.source.author, e.author)
    )
      continue
    update(version.choices, e)
  }
  const credits = new Map(),
    index = new Map(),
    requested = []
  for (const g of groups.values()) {
    g.requesters = active(g.choices)
    g.versions.sort(newest)
    for (const v of g.versions) {
      v.thanks = active(v.choices)
      if (!v.thanks.size) continue
      const works = credits.get(v.author) ?? new Set()
      works.add(g.source.id + '/' + g.language)
      credits.set(v.author, works)
    }
    if (g.requesters.size) requested.push(g)
    if (g.versions.length || g.requesters.size) {
      const langs = index.get(g.source.id) ?? new Map()
      langs.set(g.language, g)
      index.set(g.source.id, langs)
    }
  }
  requested.sort(
    (a, b) =>
      b.requesters.size - a.requesters.size ||
      a.versions.length - b.versions.length ||
      (a.source.id + '/' + a.language < b.source.id + '/' + b.language ? -1 : 1),
  )
  return { originals, versions, index, requested, credits, group }
}
function toggle(item, author) {
  const prior = item.choices.get(author)?.value
  return { active: !prior?.active, revision: (prior?.revision ?? 0) + 1 }
}
export const requestTranslation = (group, author) =>
  translation.event({
    type: 'request',
    target: group.source.id,
    language: group.language,
    ...toggle(group, author),
  })
export function thankTranslator(version, author) {
  if (version.author === author) throw Error('You can thank another contributor.')
  return translation.event({ type: 'thanks', version: version.id, ...toggle(version, author) })
}
