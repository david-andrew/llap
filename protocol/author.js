// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// A writer can circulate a small, independent publication without circulating
// a relay log. It has no authority in the link graph or the message inbox.
import { canon, hash, encode, decode } from './events.js'
import { id, instant, literal, matches, personName, postBody, signature, string } from './fields.js'
import { utf, parseJson, readBounded } from './codec.js'
import { label, signed, validate } from './statement.js'
import { canSign } from './devices.js'

export const maxAuthorBytes = 2 * 1024 * 1024
export const maxAuthorPosts = 20
export const authorPrefix = 'llap:author:1:'
const format = 'llap.author/1'
const profile = (p) => matches(p, { kind: literal('person'), name: personName, bio: string(240) })
const post = (e) => matches(e, { id, source: id, time: instant, body: postBody })
const shape = {
  format: literal(format),
  author: id,
  profile,
  issued: instant,
  posts: (list) => Array.isArray(list) && list.length <= maxAuthorPosts && list.every(post),
  sig: signature,
}
const identifier = async (author, { source, time, body }) =>
  encode(await hash(label('author.post', { author, source, time, body })))

function fail() {
  throw Error('Choose a signed writer page with up to 20 posts and 2 MiB of data.')
}

// The original key republishes material, including selected posts made on
// another device. No device grant, chain pointer or address book is required.
export async function publishAuthor(
  net,
  me,
  selected,
  issued = Date.now(),
  { includeBio = true } = {},
) {
  if (me.device || !canSign(net, me)) throw Error('Share from your active original device.')
  if (
    !Array.isArray(selected) ||
    selected.length > maxAuthorPosts ||
    new Set(selected).size !== selected.length
  )
    fail()
  const author = me.id
  const { name, bio } = net.people.get(author)
  const posts = selected.map((source) => {
    const e = net.events.get(source)
    if (
      !e ||
      e.author !== author ||
      e.body.type !== 'post' ||
      net.archived.has(source) ||
      net.withdrawn.has(source) ||
      net.removed.has(source)
    )
      throw Error('Choose only your own current posts.')
    return { source, time: e.time, body: e.body }
  })
  if (!instant(issued)) fail()
  for (const item of posts) {
    issued = Math.max(issued, item.time)
    item.id = await identifier(author, item)
  }
  const profile = { kind: 'person', name, bio: includeBio === true ? bio : '' }
  const data = { format, author, profile, issued, posts }
  return verifyAuthor(await signed('author', me, data), author)
}

export async function verifyAuthor(input, expected) {
  const page = structuredClone(input)
  if (!matches(page, shape) || utf(JSON.stringify(page)).length > maxAuthorBytes) fail()
  if (expected !== undefined && page.author !== expected)
    throw Error('This page is signed by a different writer. Your saved copy is unchanged.')
  if (page.issued > Date.now() + 120000)
    throw Error('The writer’s date is in the future. Check the clock.')
  await validate('author', page.author, page)
  const seen = new Set()
  for (const item of page.posts) {
    if (
      seen.has(item.source) ||
      item.time > page.issued ||
      (await identifier(page.author, item)) !== item.id
    )
      fail()
    seen.add(item.source)
    Object.freeze(item.body)
    Object.freeze(item)
  }
  Object.freeze(page.profile)
  Object.freeze(page.posts)
  return Object.freeze(page)
}

// Never silently roll back a local edition or switch to a different key.
export async function updateAuthor(previous, input) {
  const page = await verifyAuthor(input, previous?.author)
  if (!previous) return page
  if (page.issued < previous.issued) throw Error('You already have a newer page from this writer.')
  if (page.issued === previous.issued) {
    if (canon(page) !== canon(previous))
      throw Error('This writer has two different pages with the same date. Keep your saved copy.')
    return previous
  }
  return page
}

export async function authorText(page) {
  const content = utf(JSON.stringify(await verifyAuthor(page)))
  const stream = new Blob([content]).stream().pipeThrough(new CompressionStream('gzip'))
  return authorPrefix + encode(await readBounded(stream, maxAuthorBytes))
}
export async function readAuthor(raw, expected) {
  if (typeof raw === 'string' && raw.startsWith(authorPrefix)) {
    if (raw.length > maxAuthorBytes * 1.4) fail()
    const stream = new Blob([decode(raw.slice(authorPrefix.length))])
      .stream()
      .pipeThrough(new DecompressionStream('gzip'))
    raw = await readBounded(stream, maxAuthorBytes)
  }
  return verifyAuthor(parseJson(raw, maxAuthorBytes), expected)
}
