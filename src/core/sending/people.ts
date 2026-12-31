import type { EmailAddress } from '@shared/types'
import type { MailStore } from '../db/store'
import { oneLine, toAscii } from './addresses'

const MAX_RESULTS = 8
const MAX_SENT = 5000
/** Collecting takes some time in a large mailbox, so it is not done for every letter typed. */
const KEEP_MS = 60_000

const ROBOT = /^(?:no|do-?not|dont)[-_.]?reply|^(?:mailer-daemon|postmaster|bounces?|notifications?|newsletter)\b|[-_.+]no-?reply$/i

/** Lower case and without accents, so that "jose" finds "Jos\u00e9". */
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

interface Person extends EmailAddress {
  key: string
  nameDate: number
  sent: number
  received: number
  last: number
  words: string
}

/** People from earlier mail, for completing recipients. */
export class People {
  private known: { at: number; list: Person[] } | null = null

  constructor(private readonly store: MailStore) {}

  forget(): void {
    this.known = null
  }

  suggest(text: string): EmailAddress[] {
    const wanted = fold(text).split(/\s+/).filter(Boolean)
    if (wanted.length === 0) return []
    const hits = this.people().flatMap((person) => {
      if (!wanted.every((word) => person.words.includes(word))) return []
      // The start of a name or address is a better match than something in the middle.
      const start = wanted.every((word) => ` ${person.words}`.includes(` ${word}`))
      const group = ROBOT.test(person.address) ? 4 : (person.sent > 0 ? 0 : 2) + (start ? 0 : 1)
      return [{ person, group }]
    })
    hits.sort(
      (a, b) =>
        a.group - b.group ||
        b.person.sent - a.person.sent ||
        b.person.received - a.person.received ||
        b.person.last - a.person.last
    )
    return hits.slice(0, MAX_RESULTS).map(({ person: { name, address } }) => ({ name, address }))
  }

  private people(): Person[] {
    if (!this.known || Date.now() - this.known.at > KEEP_MS) this.known = { at: Date.now(), list: this.collect() }
    return this.known.list
  }

  private collect(): Person[] {
    const people = new Map<string, Person>()
    const add = (name: string, address: string, date: number): Person | null => {
      const key = address.toLowerCase()
      let person = people.get(key)
      if (!person) {
        const ascii = toAscii(address)
        if (!ascii) return null
        person = { key, address: ascii, name: '', nameDate: -Infinity, sent: 0, received: 0, last: 0, words: '' }
        people.set(key, person)
      }
      person.last = Math.max(person.last, date)
      if (name && date > person.nameDate) {
        person.name = name
        person.nameDate = date
      }
      return person
    }

    for (const { to, cc, date } of this.store.sentRecipients(MAX_SENT)) {
      for (const { name, address } of [...to, ...cc]) {
        const person = add(name, address, date)
        if (person) person.sent++
      }
    }
    for (const { name, address, count, last } of this.store.senders()) {
      const person = add(name, address, last)
      if (person) person.received += count
    }
    // Nobody should get to write to a spammer by accident.
    for (const { address, count } of this.store.unwantedSenders()) {
      const person = people.get(address.toLowerCase())
      if (person) person.received -= count
    }
    const own = new Set(this.store.listAccounts().map(({ email }) => (toAscii(email) ?? email).toLowerCase()))
    return [...people.values()]
      .filter(({ key, sent, received }) => !own.has(key) && (sent > 0 || received > 0))
      .map((person) => {
        const name = oneLine(person.name.slice(0, 200))
        const domain = person.address.slice(person.address.lastIndexOf('@') + 1)
        return { ...person, name, words: `${fold(name)} ${person.key} ${domain}` }
      })
  }
}
