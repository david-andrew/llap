// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { decode } from '../../protocol/events.js'
import {
  displayWords,
  fingerprint,
  languages,
  matchesWords,
  profileFingerprint,
  wordList,
} from '../../protocol/words.js'

// A public comparison with a recent device catches a wrong or stale copy.
// It cannot rule out omissions from both copies or replace a review of
// current service membership. No password or invitation is needed here.
export async function reviewAccess(
  review,
  prompt,
  language = process.env.LLAP_LANGUAGE ?? 'english',
) {
  if (!Object.hasOwn(languages, language))
    throw Error('Choose a language from the LLAP word lists.')
  const list = wordList(
    readFileSync(new URL('../../words/' + language + '.txt', import.meta.url), 'utf8'),
  )
  const rl = prompt ? null : createInterface({ input: process.stdin, output: process.stdout })
  const ask = prompt ?? ((text) => rl.question(text))
  const cancel = () => {
    throw Error('Review stopped. The copy is still offline. No access was enabled.')
  }
  try {
    const { origin, records, tip, people } = review
    if (records) {
      const mark = fingerprint(decode(tip))
      const entered = await ask(
        'This copy has ' +
          records +
          ' signed changes at ' +
          origin +
          '.\n' +
          'On a trusted device with the latest updates, open Settings → Service status → Compare saved history.\n' +
          'Check the address and count. Choose ' +
          languages[language] +
          '. If either differs, stop.\n' +
          'Enter the eight history words or the five letter and number groups. Never enter a password.\nHistory check > ',
      )
      if (
        !matchesWords(entered, mark, list) &&
        entered.toUpperCase().replace(/[\s-]/g, '') !== mark.hex
      )
        throw Error(
          'The history check did not match. Keep this copy offline and find the latest backup.',
        )
    }
    const current = await ask(
      'Check with the group for newer changes, removed devices and people who lost access.\nHave you confirmed this is the latest history and stopped the old service? [yes/no] ',
    )
    if (current.trim().toLowerCase() !== 'yes') cancel()
    const allow = new Set()
    for (const person of people) {
      const words = displayWords(await profileFingerprint(person.key), list)
      const input = await ask(
        '\n' +
          (person.organizer ? 'Organizer' : 'Member') +
          ' · ' +
          JSON.stringify(person.name) +
          '\n' +
          'Check their personal words with someone you trust.\n' +
          words.join(' ') +
          '\n' +
          'Allow this profile back? Type yes, no or stop. ',
      )
      const answer = input.trim().toLowerCase()
      if (answer === 'yes') allow.add(person.key)
      else if (answer !== 'no') cancel()
    }
    const confirmed = await ask(
      'Allow ' +
        allow.size +
        ' of ' +
        people.length +
        ' profiles? Those left out stay disabled. [yes/no] ',
    )
    if (confirmed.trim().toLowerCase() !== 'yes') cancel()
    return allow
  } finally {
    rl?.close()
  }
}
