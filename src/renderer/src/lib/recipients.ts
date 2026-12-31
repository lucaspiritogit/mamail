import type { EmailAddress } from '@shared/types'
import { cleanText } from './format'

export interface Entry {
  start: number
  end: number
  text: string
}

/** The entries of a recipient field. Commas and semicolons inside quotes belong to a name. */
export function splitEntries(value: string): Entry[] {
  const entries: Entry[] = []
  let start = 0
  let quoted = false
  for (let index = 0; index <= value.length; index++) {
    const char = value[index]
    if (quoted && char === '\\') index++
    else if (char === '"') quoted = !quoted
    else if (char === undefined || (!quoted && (char === ',' || char === ';'))) {
      entries.push({ start, end: index, text: value.slice(start, index) })
      start = index + 1
    }
  }
  // A backslash at the very end skips the end itself.
  if (start <= value.length && entries.at(-1)?.end !== value.length) {
    entries.push({ start, end: value.length, text: value.slice(start) })
  }
  return entries
}

export const entryAt = (value: string, caret: number): Entry =>
  splitEntries(value).find((entry) => caret <= entry.end) ?? { start: value.length, end: value.length, text: '' }

const ADDRESS = /^[^\s<>()[\]:;,"\\@]+@[^\s<>()[\]:;,"\\@]+$/

export const isAddress = (text: string): boolean => ADDRESS.test(text)

export const hasRecipient = (value: string): boolean => splitEntries(value).some((entry) => entry.text.trim() !== '')

/** What to look up for an entry, or null when there is nothing left to complete. */
export function queryFor(entry: Entry): string | null {
  const text = entry.text.trim()
  if (text.includes('<') || text.includes('>')) return null
  return text.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1').trim() || null
}

/** The name as it may be shown, or an empty string when it says no more than the address. */
export function displayName({ name, address }: EmailAddress): string {
  const clean = cleanText(name)
  return clean.toLowerCase() === address.toLowerCase() ? '' : clean
}

export function formatRecipient(person: EmailAddress): string {
  const name = displayName(person)
  if (!name) return person.address
  const safe = /[^\p{L}\p{N}\p{M} '_-]/u.test(name) ? `"${name.replace(/["\\]/g, '\\$&')}"` : name
  return `${safe} <${person.address}>`
}

/** Replaces one entry and leaves the others as they were typed. */
export function completeEntry(value: string, entry: Entry, person: EmailAddress): { value: string; caret: number } {
  const before = value.slice(0, entry.start)
  const after = value.slice(entry.end)
  const text = `${before && !/\s$/.test(before) ? ' ' : ''}${formatRecipient(person)}`
  const isLast = after.trim() === ''
  const head = `${before}${text}${isLast ? ', ' : ''}`
  return { value: isLast ? head : head + after, caret: head.length }
}
