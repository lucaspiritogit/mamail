import type { Account, Draft, EmailAddress, Folder, MessageDetail } from '@shared/types'
import { cleanText } from './format'

/** The first line of what follows is not the writer's own text any more. */
const QUOTE_START = [
  /^-{2,}\s*(forwarded message|original message|mensaje reenviado|mensaje original)\b/i,
  /^(on|el)\s.{4,300}\s(wrote|escribió)\s*:\s*$/i
]

/** The text without quoted lines, so that words of someone else are not taken for the writer's. */
export function ownText(text: string): string {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => QUOTE_START.some((pattern) => pattern.test(line.trim())))
  // An answer may stand below or between the quoted lines, so only a forwarded mail ends the text for good.
  const isForward = start >= 0 && lines[start]!.trim().startsWith('--')
  return (isForward ? lines.slice(0, start) : lines)
    .filter((line) => !line.startsWith('>') && !QUOTE_START.some((pattern) => pattern.test(line.trim())))
    .join('\n')
}

const ATTACHMENT =
  /(?<!\p{L})(attach(ed|ment|ments|ing)?|enclosed|adjunt(o|a|os|as|é|amos|ar|ando|e|en|ado|ada|ados|adas))(?!\p{L})/iu

export const mentionsAttachment = (text: string): boolean => ATTACHMENT.test(ownText(text))

/** What the writer has probably forgotten, as the end of a question. */
export function forgotten(fields: { subject: string; text: string }, attachments: number): string[] {
  const missing: string[] = []
  if (!fields.subject.trim()) missing.push('subject')
  if (attachments === 0 && mentionsAttachment(fields.text)) missing.push('attachment')
  return missing
}

/** Whether "reply all" reaches anyone whom "reply" does not. The engine leaves out every own address, too. */
export function hasOthers(message: Pick<MessageDetail, 'fromAddress' | 'to' | 'cc'>, ownAddresses: string[]): boolean {
  const own = new Set(ownAddresses.map((address) => address.toLowerCase()))
  const from = message.fromAddress.toLowerCase()
  const addresses = (people: EmailAddress[]): string[] =>
    people.map((person) => person.address.toLowerCase()).filter((address) => address && !own.has(address) && address !== from)
  // An answer to one's own mail goes to its recipients anyway.
  if (own.has(from)) return addresses(message.cc).length > 0
  return addresses([...message.to, ...message.cc]).length > 0
}

const KEY = 'mamail.last-sender'

export function rememberSender(accountId: number): void {
  try {
    localStorage.setItem(KEY, String(accountId))
  } catch {
    // Browsers that block storage start with the first account.
  }
}

/** The account of the open folder, else the one that sent last, else the first that can send. */
export function defaultSender(accounts: Account[], folder: Folder | undefined): Account | undefined {
  let last = NaN
  try {
    last = Number(localStorage.getItem(KEY))
  } catch {
    // See rememberSender.
  }
  const ready = accounts.filter((account) => account.sending === 'ready')
  return (
    accounts.find((account) => account.id === folder?.accountId) ??
    ready.find((account) => account.id === last) ??
    ready[0] ??
    accounts[0]
  )
}

export const hasContent = (draft: Pick<Draft, 'to' | 'cc' | 'bcc' | 'subject' | 'text' | 'attachments'>): boolean =>
  [draft.to, draft.cc, draft.bcc, draft.subject, draft.text].some((text) => text.trim() !== '') || draft.attachments.length > 0

export const isOnItsWay = (draft: Draft): boolean => draft.status === 'queued' || draft.status === 'sending'

/** The reason alone. The text of an address in it must not be taken for a technical error, so it is shown as it is. */
export const whyNotSent = (error: string | null): string =>
  cleanText(error ?? '').replace(/^(this|the) mail was not sent\.\s*/i, '') || 'Something went wrong. Try again.'

/** Someone has to look at it: it was not sent, or nobody knows. */
export const needsAttention = (draft: Draft): boolean =>
  draft.status === 'unconfirmed' || (draft.status === 'editing' && draft.error !== null)
