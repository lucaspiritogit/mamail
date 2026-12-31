import addressparser from 'nodemailer/lib/addressparser'
import type { EmailAddress } from '@shared/types'
import { normalizeHostname } from '../hostname'
import { UserError } from '../user-error'

/** Common mail servers stop at 100 per message. */
export const MAX_RECIPIENTS = 100

/** Control characters, and invisible ones that can turn around or hide what a name says. */
const UNSAFE = /[\p{Cc}\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/gu

/** One line without anything that could end a header or mislead a reader. */
export const oneLine = (text: string): string => text.replace(UNSAFE, ' ').replace(/ {2,}/g, ' ').trim()

/** The address as it goes to the server, with the domain in ASCII. Null when it is none. */
export function toAscii(address: string): string | null {
  const at = address.lastIndexOf('@')
  const local = address.slice(0, at)
  const domain = at > 0 ? normalizeHostname(address.slice(at + 1)) : null
  // Printable ASCII without anything that has a meaning in SMTP or in an address list.
  return domain && local.length <= 64 && /^[^\s"(),:;<>@[\\\]\x00-\x20\x7f-\uffff]+$/.test(local) ? `${local}@${domain}` : null
}

const shorten = (text: string): string => (text.length > 80 ? `${text.slice(0, 80)}\u2026` : text)

function explain(entry: string): string {
  const shown = shorten(oneLine(entry))
  const local = entry.slice(0, entry.lastIndexOf('@'))
  return entry.includes('@') && !/\s/.test(entry) && /[^\x00-\x7f]/.test(local)
    ? `Mamail cannot send to "${shown}", because the part before the @ has special letters.`
    : `"${shown}" is not a complete email address. Correct or remove it.`
}

/** Reads a field as a person types it. Throws a UserError that names the first entry that is no address. */
export function parseRecipients(field: string): EmailAddress[] {
  return addressparser(field, { flatten: true }).map(({ name, address }) => {
    const ascii = toAscii(address)
    if (!ascii) throw new UserError(explain(address || name))
    return { name: oneLine(name), address: ascii }
  })
}

export interface Recipients {
  to: EmailAddress[]
  cc: EmailAddress[]
  bcc: EmailAddress[]
  /** Every address once. */
  all: string[]
}

export function readRecipients(draft: { to: string; cc: string; bcc: string }): Recipients {
  const [to, cc, bcc] = [draft.to, draft.cc, draft.bcc].map(parseRecipients) as [EmailAddress[], EmailAddress[], EmailAddress[]]
  const all = new Map([...to, ...cc, ...bcc].map(({ address }) => [address.toLowerCase(), address]))
  if (all.size === 0) throw new UserError('Add at least one recipient.')
  if (all.size > MAX_RECIPIENTS) throw new UserError(`A mail can have at most ${MAX_RECIPIENTS} recipients. This one has ${all.size}.`)
  return { to, cc, bcc, all: [...all.values()] }
}

/** Writes a person so that parseRecipients reads the same back. */
export function formatAddress({ name, address }: EmailAddress): string {
  const clean = oneLine(name)
  if (!clean || clean.toLowerCase() === address.toLowerCase()) return address
  const plain = /^[\p{L}\p{N}\p{M} '_-]+$/u.test(clean)
  return `${plain ? clean : `"${clean.replace(/["\\]/g, '\\$&')}"`} <${address}>`
}
