import PostalMime, { type Address, type Email } from 'postal-mime'
import type { ComposeKind, EmailAddress } from '@shared/types'
import type { NewDraft } from '../db/draft-store'
import { visibleText } from '../../mcp/visible-text'
import { UserError } from '../user-error'
import { formatAddress, oneLine, toAscii } from './addresses'
import { checkAttachments, safeFilename, safeMimeType } from './files'

const MAX_QUOTE = 50_000
const MAX_SUBJECT = 900
const MAX_REFERENCES = 20
/** Invisible characters that can carry text a person does not see. The joiners of emoji and scripts stay. */
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e0fff}]/gu

export interface ComposeContext {
  accountId: number
  /** Addresses of all accounts in Mamail. */
  own: string[]
}

type Source = Pick<Email, 'from' | 'replyTo' | 'to' | 'cc' | 'subject' | 'date' | 'messageId' | 'inReplyTo' | 'references' | 'html' | 'text' | 'attachments'>

const people = (list: Address[] | undefined): EmailAddress[] =>
  (list ?? [])
    .flatMap((entry) => entry.group ?? [entry])
    .flatMap(({ name, address }) => {
      const ascii = toAscii(address ?? '')
      return ascii ? [{ name: oneLine(name ?? '').slice(0, 200), address: ascii }] : []
    })

const unique = (list: EmailAddress[], taken = new Set<string>()): EmailAddress[] =>
  list.filter(({ address }) => {
    const key = address.toLowerCase()
    return !taken.has(key) && taken.add(key)
  })

export function recipientsOf(kind: ComposeKind, mail: Source, ownAddresses: string[]): { to: EmailAddress[]; cc: EmailAddress[] } {
  const own = new Set(ownAddresses.map((address) => (toAscii(address) ?? address).toLowerCase()))
  const others = (list: EmailAddress[]): EmailAddress[] => list.filter(({ address }) => !own.has(address.toLowerCase()))
  const from = people(mail.from && [mail.from])
  const [replyTo, to, cc] = [mail.replyTo, mail.to, mail.cc].map(people) as [EmailAddress[], EmailAddress[], EmailAddress[]]
  // An answer to one's own mail is for the people it was sent to.
  const sentByMe = from.length > 0 && others(from).length === 0
  const base = unique(sentByMe ? to : replyTo.length > 0 ? replyTo : from)
  if (kind === 'reply') return { to: base, cc: [] }

  const taken = new Set<string>()
  const all = {
    to: unique(others(sentByMe ? to : [...base, ...to]), taken),
    cc: unique(others(cc), taken)
  }
  // Nobody but me: then it really is meant for me.
  return all.to.length + all.cc.length > 0 ? all : { to: base, cc: [] }
}

const PREFIX = { reply: ['Re: ', /^(?:\s*re\s*(?:\[\d+\]|\(\d+\))?\s*:)+\s*/i], forward: ['Fwd: ', /^(?:\s*fwd?\s*:)+\s*/i] } as const

export function prefixed(kind: 'reply' | 'forward', subject: string): string {
  const [prefix, existing] = PREFIX[kind]
  return (prefix + oneLine(subject).replace(existing, '')).slice(0, MAX_SUBJECT).trimEnd()
}

const messageIds = (value: string | undefined): string[] =>
  (value?.match(/<[\x21-\x3b\x3d\x3f-\x7e]{1,250}>/g) ?? []).filter((id, index, list) => list.indexOf(id) === index)

/** RFC 5322 3.6.4. A long conversation keeps its first message and the newest ones. */
export function referencesOf(mail: Pick<Source, 'messageId' | 'inReplyTo' | 'references'>): string[] {
  const earlier = messageIds(mail.references)
  const parents = earlier.length > 0 ? earlier : messageIds(mail.inReplyTo).slice(0, 1)
  const all = [...new Set([...parents, ...messageIds(mail.messageId).slice(0, 1)])]
  return all.length > MAX_REFERENCES ? [all[0]!, ...all.slice(1 - MAX_REFERENCES)] : all
}

function readableText(mail: Source): string {
  const text = mail.text?.trim() ? mail.text : mail.html ? visibleText(mail.html).text : ''
  const clean = text.slice(0, MAX_QUOTE * 2).replace(/\r\n?/g, '\n').replace(UNSEEN, '').trim()
  return clean.length > MAX_QUOTE ? `${clean.slice(0, MAX_QUOTE).trimEnd()}\n[...]` : clean
}

/** In UTC, because a server does not know where its owner is. */
function readableDate(value: string | undefined): string | null {
  const date = new Date(value ?? NaN)
  if (Number.isNaN(date.getTime())) return null
  const day = date.toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
  return `${day} at ${date.toISOString().slice(11, 16)} UTC`
}

function quoted(mail: Source): string {
  const date = readableDate(mail.date)
  const [from] = people(mail.from && [mail.from])
  const who = from ? formatAddress(from) : 'somebody'
  const text = readableText(mail)
  if (!text) return ''
  const lines = text.split('\n').map((line) => (line.startsWith('>') ? `>${line}` : `> ${line}`.trimEnd()))
  return `\n\n${date ? `On ${date}, ${who}` : who} wrote:\n${lines.join('\n')}\n`
}

function forwarded(mail: Source): string {
  const list = (addresses: Address[] | undefined): string => {
    const all = people(addresses)
    return all.slice(0, 50).map(formatAddress).join(', ') + (all.length > 50 ? ` and ${all.length - 50} more` : '')
  }
  const header = [
    ['From', list(mail.from && [mail.from])],
    ['Date', readableDate(mail.date) ?? ''],
    ['Subject', oneLine(mail.subject ?? '').slice(0, MAX_SUBJECT)],
    ['To', list(mail.to)],
    ['Cc', list(mail.cc)]
  ].flatMap(([name, value]) => (value ? [`${name}: ${value}`] : []))
  return `\n\n---------- Forwarded message ----------\n${header.join('\n')}\n\n${readableText(mail)}\n`
}

const toBuffer = (content: ArrayBuffer | Uint8Array | string): Buffer =>
  typeof content === 'string'
    ? Buffer.from(content)
    : content instanceof Uint8Array
      ? Buffer.from(content.buffer, content.byteOffset, content.byteLength)
      : Buffer.from(content)

/** Starts an answer to, or a copy of, the original message in `source`. */
export async function composeFrom(
  kind: 'reply' | 'reply-all' | 'forward',
  source: Buffer,
  { accountId, own }: ComposeContext
): Promise<NewDraft> {
  let mail: Email
  try {
    // An attached mail stays an attachment instead of becoming part of the text.
    mail = await PostalMime.parse(source, { forceRfc822Attachments: true })
  } catch {
    throw new UserError('The original message is damaged, so Mamail cannot answer or forward it.')
  }
  if (kind === 'forward') {
    const attachments = mail.attachments.map(({ filename, mimeType, content }) => ({
      filename: safeFilename(filename || (mimeType === 'message/rfc822' ? 'message.eml' : 'attachment')),
      mimeType: safeMimeType(mimeType),
      data: toBuffer(content)
    }))
    try {
      checkAttachments(attachments.map(({ data }) => ({ size: data.length })))
    } catch (error) {
      throw new UserError(`This message cannot be forwarded. ${(error as Error).message}`)
    }
    return {
      kind, accountId, to: '', cc: '', bcc: '', subject: prefixed('forward', mail.subject ?? ''), text: forwarded(mail),
      inReplyTo: null, references: referencesOf(mail), attachments
    }
  }
  const { to, cc } = recipientsOf(kind, mail, own)
  return {
    kind,
    accountId,
    to: to.map(formatAddress).join(', '),
    cc: cc.map(formatAddress).join(', '),
    bcc: '',
    subject: prefixed('reply', mail.subject ?? ''),
    text: quoted(mail),
    inReplyTo: messageIds(mail.messageId)[0] ?? null,
    references: referencesOf(mail),
    attachments: []
  }
}
