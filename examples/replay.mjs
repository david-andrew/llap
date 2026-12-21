// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { parseJson, maxWireBytes } from '../protocol/codec.js'
import { verify } from '../protocol/events.js'
import { linkStatus } from '../protocol/links.js'
import { Network } from '../protocol/network.js'

const vectors = parseJson(await readFile(new URL('../docs/replay.json', import.meta.url)))
const { records, now, cases } = vectors
const people = ['A', 'B', 'C', 'D']
const entries = (map) => Object.fromEntries(Object.entries(records).map(([k, v]) => [k, map(v)]))

// A port can take just the public wires and case descriptions on stdin.
// Fixture nicknames never belong in a real protocol message.
export function inputs() {
  return {
    format: vectors.format,
    now,
    records: entries((record) => record.wire),
    cases: cases.map(({ expect, ...input }) => input),
  }
}

function project(net, { records, now }, byID) {
  const profile = (name) => records[name].author
  const a = profile('A'),
    b = profile('B')
  const pair = {}
  const { available, mine, theirs, match } = linkStatus(net, a, b, now)
  if (!available) pair.blocked = true
  if (match) pair.match = [byID(match.mine), byID(match.theirs)]
  if (net.renewed.has(a + '/' + b)) pair.renewed = true
  if (mine || theirs) pair.pending = [mine, theirs].filter(Boolean).map(byID)
  const epoch = net.epoch(a, b)
  if (epoch.length) pair.epoch = epoch.map(byID)
  const heads = {},
    messages = [],
    grants = {},
    frozen = []
  for (const name of people) {
    const key = profile(name)
    if (net.forks.has(key)) frozen.push(name)
    else if (net.people.has(key)) heads[name] = byID(net.heads.get(key))
    for (const peer of people)
      if (name < peer && net.canMessage(key, profile(peer))) messages.push(name + peer)
  }
  for (const device of net.devices.values()) {
    if (!net.forks.has(device.owner)) grants[byID(device.grant)] = [device.state, byID(device.head)]
  }
  const concerns = {}
  for (const { author, weight } of net.concerns(a, profile('C')).sources) {
    const name = people.find((k) => profile(k) === author)
    assert.ok(name)
    concerns[name] = weight
  }
  const result = { tip: net.tip, heads, pair, messages }
  if (Object.keys(grants).length) result.grants = grants
  if (frozen.length) result.frozen = frozen
  if (net.archived.size) result.archived = Array.from(net.archived, byID).sort()
  if (net.withdrawn.size) result.withdrawn = Array.from(net.withdrawn, byID).sort()
  if (Object.keys(concerns).length) result.concerns = concerns
  return result
}

export async function replay() {
  const data = inputs()
  const label = new Map()
  const byID = (id) => {
    assert.ok(label.has(id), 'Unexpected event ID in replay output')
    return label.get(id)
  }
  const out = { ids: {}, cases: {} }
  for (const [name, wire] of Object.entries(data.records)) {
    out.ids[name] = (await verify(wire)).id
    label.set(out.ids[name], name)
  }
  for (const { name, replay, refuse } of data.cases) {
    const net = new Network()
    for (const record of replay) await net.replay(data.records[record])
    if (refuse) await assert.rejects(net.replay(data.records[refuse]))
    const view = project(net, data, byID)
    if (refuse) view.refused = refuse
    out.cases[name] = view
  }
  return out
}

export function compare(actual) {
  assert.deepEqual(Object.keys(actual).sort(), ['cases', 'ids'])
  assert.deepEqual(
    actual.ids,
    entries((record) => record.id),
  )
  assert.deepEqual(Object.keys(actual.cases).sort(), cases.map((entry) => entry.name).sort())
  for (const { name, expect } of cases) {
    try {
      assert.deepEqual(actual.cases[name], expect)
    } catch (error) {
      error.message = name + '\n' + error.message
      throw error
    }
  }
  return (
    Object.keys(records).length + ' signed records and ' + cases.length + ' replay cases agree.'
  )
}

async function fromStdin() {
  const buffers = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > maxWireBytes) throw Error('Result exceeds 500 KiB.')
    buffers.push(chunk)
  }
  return parseJson(Buffer.concat(buffers))
}

if (import.meta.main) {
  const mode = process.argv[2]
  if (mode === '--input') console.log(JSON.stringify(inputs()))
  else if (mode === '--output') console.log(JSON.stringify(await replay()))
  else if (mode === '--check') console.log(compare(await fromStdin()))
  else if (!mode) console.log(compare(await replay()))
  else throw Error('Use --input, --output, --check or no argument.')
}
