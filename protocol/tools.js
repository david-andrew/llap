// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { extension } from './extensions.js'
import { id, matches, literal, string } from './fields.js'

// Plain data only. Clients supply every control, behavior and destination.
const line = (max) => (s) =>
  string(max, true)(s) && s === s.trim() && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(s)
const size = (array, min, max) => Array.isArray(array) && array.length >= min && array.length <= max
const distinct = (items) => new Set(items).size === items.length
const options = (items) =>
  size(items, 0, 8) && items.length !== 1 && items.every(line(32)) && distinct(items)
const fields = (items) =>
  size(items, 1, 6) &&
  items.every((field) => matches(field, { label: line(48), options })) &&
  distinct(items.map((field) => field.label))
const answers = (items) => items === null || (size(items, 1, 6) && items.every(line(240)))

export const tools = extension('llap.tools.v1', (v) => {
  if (matches(v, { type: literal('list'), title: line(60), purpose: line(240), fields })) return v
  if (
    matches(v, {
      type: literal('entry'),
      tool: id,
      answers,
      revision: (n) => Number.isSafeInteger(n) && n > 0,
    })
  )
    return v
  if (matches(v, { type: literal('close'), tool: id })) return v
  throw Error(
    'Use a title, a purpose and one to six different fields. Give each choice field two to eight different options.',
  )
})

function fits(list, values) {
  if (values === null) return true
  const fields = list.value.fields
  return (
    values.length === fields.length &&
    fields.every(({ options }, i) => !options.length || options.includes(values[i]))
  )
}
function newer(event, prior) {
  if (!prior) return true
  const a = event.value,
    b = prior.value
  if (a.revision !== b.revision) return a.revision > b.revision
  if ((a.answers === null) !== (b.answers === null)) return a.answers === null
  return event.id > prior.id
}

// Decide revisions before applying personal filters. A hidden edit or a
// withdrawal must never reveal an older entry. Resolve by ID, not arrival.
export function toolbox(net, viewer, { muted, hidden } = {}) {
  const records = tools.read(net, viewer)
  const lists = new Map(),
    mine = new Map(),
    definitions = new Map()
  for (const e of records) {
    if (e.value.type !== 'list') continue
    definitions.set(e.id, e)
    if (muted?.has(e.author) || hidden?.has(e.id)) continue
    lists.set(e.id, { ...e, entries: new Map(), changes: new Map() })
  }
  for (const e of records) {
    const v = e.value
    if (v.type === 'list') continue
    const list = lists.get(v.tool)
    if (v.type === 'close') {
      if (list?.author === e.author) lists.delete(v.tool)
      continue
    }
    const definition = definitions.get(v.tool)
    if (definition && !fits(definition, v.answers)) continue
    // Keep control over your contribution even after losing the path to the owner.
    if (e.author === viewer && newer(e, mine.get(v.tool))) mine.set(v.tool, e)
    if (!list || muted?.has(e.author) || net.blocked(list.author, e.author)) continue
    if (newer(e, list.changes.get(e.author))) list.changes.set(e.author, e)
  }
  for (const list of lists.values()) {
    for (const [author, e] of list.changes) {
      if (e.value.answers !== null && !hidden?.has(e.id)) list.entries.set(author, e)
    }
  }
  return { lists, mine }
}

export function entryFor(index, tool, values) {
  const list = index.lists.get(tool),
    prior = index.mine.get(tool)
  if (values === null ? !prior?.value.answers : !list || !answers(values) || !fits(list, values))
    throw Error('Check that the list is open and each field has an answer.')
  return tools.event({
    type: 'entry',
    tool,
    answers: values,
    revision: (prior?.value.revision ?? 0) + 1,
  })
}
