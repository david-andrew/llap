// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { extension } from './extensions.js'
import { id, literal, matches, string } from './fields.js'

export const positions = Object.freeze(['agree', 'unsure', 'disagree'])
export const relations = Object.freeze(['support', 'challenge', 'steelman', 'alternative'])
const statement = string(1400, true)
const citation = string(400, true)
const revision = (n) => Number.isSafeInteger(n) && n > 0
const optional = { source: citation }

export const consensus = extension('llap.consensus.v1', (value) => {
  if (
    matches(value, { type: literal('claim'), text: statement }, { ...optional, target: id }) ||
    matches(value, { type: literal('axis'), target: id, text: string(120, true) }) ||
    matches(
      value,
      {
        type: literal('point'),
        parent: id,
        relation: (r) => relations.includes(r),
        text: statement,
      },
      optional,
    ) ||
    matches(value, {
      type: literal('stance'),
      point: id,
      position: (p) => p === null || positions.includes(p),
      revision,
    }) ||
    matches(value, { type: literal('withdraw'), point: id })
  )
    return value
  throw Error('Check the statement, source and response fields.')
})

const amounts = () => ({ agree: 0, unsure: 0, disagree: 0 })
const total = (o) => o.agree + o.unsure + o.disagree
const byId = (a, b) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1)
const byTime = (a, b) => a.time - b.time || byId(a, b)

// One profile per point. Each direct link contributes at most its strongest
// response. Include uncertainty and keep raw responses available for review.
export function summarize(net, viewer, item) {
  const raw = amounts(),
    weighted = amounts(),
    branches = new Map(),
    responses = []
  const routes = item.subject ? net.paths(viewer, item.subject) : net.paths(viewer)
  let mine = null,
    excluded = 0
  if (!item.withdrawn)
    for (const change of [...item.stances.values()].sort(byId)) {
      const position = change.value.position
      if (position === null) continue
      const author = change.author
      const self = author === viewer
      const branch = routes.firstHop(author)
      const distance = routes.distance(author)
      const strength =
        !self && author !== item.subject && branch ? 2 ** -Math.max(0, distance - 1) : 0
      raw[position]++
      if (self) mine = position
      else if (!strength) excluded++
      responses.push({ author, position, branch, distance, strength, self })
      if (!strength) continue
      const closest = branches.get(branch) ?? amounts()
      closest[position] = Math.max(strength, closest[position])
      branches.set(branch, closest)
    }
  for (const closest of branches.values()) {
    const cap = Math.max(...Object.values(closest))
    for (const choice of positions) weighted[choice] += cap * (closest[choice] / total(closest))
  }
  const weight = total(weighted)
  return {
    mine,
    raw,
    weighted,
    weight,
    branches: branches.size,
    excluded,
    count: total(raw),
    responses,
    agreement: weight ? weighted.agree / weight : null,
  }
}

// Read active records in multiple passes. Independent author logs can arrive in
// any order. Only a rooted, visible tree can acquire responses or children.
export function discussions(net, viewer, { hidden = new Set(), muted = new Set() } = {}) {
  const reach = net.paths(viewer)
  const visible = (e) => reach.has(e.author) && !muted.has(e.author) && !hidden.has(e.id)
  const talk = (x, y) =>
    x === y || (!net.blocks.size && reach.has(x) && reach.has(y)) || net.canMessage(x, y)
  const active = new Map(),
    reports = new Map()
  for (const e of net.activeEvents()) {
    const b = e.body
    if (b.type === 'report') {
      const key = e.author + '/' + b.to
      if (net.choices && net.choices.get(e.author + '/report/' + b.to)?.id !== e.id) continue
      if (
        visible(e) &&
        b.reason &&
        reach.has(b.to) &&
        !muted.has(b.to) &&
        net.reports.get(key)?.reason === b.reason
      )
        reports.set(key, e)
      else reports.delete(key)
    } else if (
      visible(e) &&
      !net.removed.has(e.id) &&
      (b.type === 'post' ||
        b.type === 'reply' ||
        (b.type === 'app' && b.namespace !== consensus.namespace))
    )
      active.set(e.id, e)
  }
  function anchorAllowed(target, author) {
    let event = active.get(target)
    while (event) {
      if (!talk(author, event.author) || !talk(viewer, event.author)) return false
      if (event.body.type !== 'reply') return true
      event = active.get(event.body.parent)
    }
    return false
  }
  const records = consensus.read(net, viewer).filter((e) => visible(e) && talk(viewer, e.author))
  const points = new Map(),
    attached = new Map(),
    waiting = new Map(),
    roots = [],
    queue = []
  function add(e, root, parent) {
    const node = {
      ...e,
      root: root?.id ?? e.id,
      subject: root?.subject ?? e.subject,
      parent: parent?.id,
      depth: parent ? parent.depth + 1 : 0,
      children: [],
      stances: new Map(),
      withdrawn: false,
    }
    if (parent) parent.children.push(node)
    points.set(e.id, node)
    queue.push(node)
    return node
  }
  for (const e of reports.values()) {
    if (!talk(viewer, e.author)) continue
    add({
      id: e.id,
      time: e.time,
      author: e.author,
      subject: e.body.to,
      value: { type: 'report', reason: e.body.reason },
    })
  }
  for (const e of records) {
    const v = e.value
    if (v.type === 'claim' || v.type === 'axis') {
      if (v.target && !anchorAllowed(v.target, e.author)) continue
      const root = add(e)
      // A reviewer can propose a criterion without endorsing it. Only the
      // author of the item being evaluated is excluded from rating that item.
      if (v.type === 'axis') root.evaluated = active.get(v.target).author
      else roots.push(root)
      if (v.target) {
        const list = attached.get(v.target) ?? []
        list.push(root)
        attached.set(v.target, list)
      }
    } else if (v.type === 'point') {
      const list = waiting.get(v.parent) ?? []
      list.push(e)
      waiting.set(v.parent, list)
    }
  }
  for (const parent of queue) {
    const root = points.get(parent.root)
    for (const e of waiting.get(parent.id) ?? []) {
      if (points.has(e.id) || !talk(parent.author, e.author) || !talk(root.author, e.author))
        continue
      add(e, root, parent)
    }
    parent.children.sort(byTime)
  }
  for (const e of records) {
    const v = e.value
    if (v.type !== 'stance' && v.type !== 'withdraw') continue
    const point = points.get(v.point)
    if (!point) continue
    if (v.type === 'withdraw') {
      if (e.author === point.author && point.value.type !== 'report') point.withdrawn = true
      continue
    }
    if (
      (point.evaluated ?? point.author) === e.author ||
      !talk(e.author, point.author) ||
      (point.evaluated && !talk(e.author, point.evaluated)) ||
      !talk(e.author, points.get(point.root).author)
    )
      continue
    const old = point.stances.get(e.author)
    if (
      !old ||
      v.revision > old.value.revision ||
      (v.revision === old.value.revision && byId(e, old) > 0)
    )
      point.stances.set(e.author, e)
  }
  for (const point of queue.reverse())
    point.descendants = point.children.reduce((n, c) => n + c.descendants + 1, 0)
  for (const list of attached.values()) list.sort(byTime).reverse()
  roots.sort(byTime).reverse()
  const cache = new Map()
  return {
    points,
    roots,
    attached,
    reports,
    summary(point) {
      if (!point || points.get(point.id) !== point) throw Error('This point is unavailable.')
      if (!cache.has(point.id)) cache.set(point.id, summarize(net, viewer, point))
      return cache.get(point.id)
    },
  }
}

export function response(point, author, position) {
  if (!point || point.withdrawn || (point.evaluated ?? point.author) === author)
    throw Error('Choose an active point written by another person.')
  const prior = point.stances.get(author)
  return consensus.event({
    type: 'stance',
    point: point.id,
    position,
    revision: 1 + (prior?.value.revision ?? 0),
  })
}
