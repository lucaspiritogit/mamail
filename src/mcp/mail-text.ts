import { randomBytes } from 'node:crypto'
import type { EmailAddress, MessageDetail, MessageSummary } from '@shared/types'
import { visibleText, type MailLink } from './visible-text'

/** Characters of one body per call. Claude Code cuts tool results at 25,000 tokens. */
export const BODY_PAGE = 20_000
const MAX_BODY = 200_000
const MAX_LINKS = 50

/**
 * Control, invisible and direction characters, and the Unicode tag block. They are no use to an agent and can hide
 * text from people that a model still reads.
 */
const UNSEEN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\uffff\u{e0000}-\u{e0fff}]/gu

/** Anything that looks like the markers around a body, whatever is between the words. */
const MARKER = /(?:BEGIN|END)[\s\p{P}\p{S}]*UNTRUSTED[\s\p{P}\p{S}]*MAIL/giu

const clean = (text: string): string =>
  text.replace(/\r\n?/g, '\n').replace(UNSEEN, '').replace(MARKER, '[removed marker]')

/** One line of text from outside, with a limited length. */
export function line(text: string, max: number): string {
  const flat = clean(text.slice(0, max * 4)).replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}\u2026` : flat
}

export const isoDate = (date: number): string | null => {
  const value = new Date(date)
  return Number.isNaN(value.getTime()) ? null : value.toISOString()
}

interface Described {
  /** Everything the sender controls is in here. */
  untrusted_mail: object
}

export const describeSummary = (message: MessageSummary): Described => ({
  ...{
    message_id: message.id,
    account_id: message.accountId,
    folder_id: message.folderId,
    date: isoDate(message.date),
    read: message.seen,
    starred: message.flagged,
    has_attachments: message.hasAttachments
  },
  untrusted_mail: {
    from_name: line(message.fromName, 200),
    from_address: line(message.fromAddress, 320),
    subject: line(message.subject, 300),
    preview: line(message.snippet, 200)
  }
})

const plainLinks = (text: string): MailLink[] =>
  [...new Set(text.match(/https?:\/\/[^\s<>"')\]]+/gi) ?? [])].map((url) => ({ text: '', url }))

const people = (list: EmailAddress[]): string[] =>
  list.slice(0, 30).map(({ name, address }) => line(name ? `${name} <${address}>` : address, 400))

export function describeMessage(message: MessageDetail, offset: number): object {
  // The HTML part is what people see. A different text part would be a way to talk to the agent only.
  const html = message.html?.trim() ? visibleText(message.html) : null
  const shown = html && (html.text || html.hiddenRemoved || !message.text?.trim()) ? html : null
  const body = clean(shown ? shown.text : (message.text ?? '').slice(0, MAX_BODY)).slice(0, MAX_BODY)
  const links = shown ? shown.links : plainLinks(body)
  const end = offset + BODY_PAGE
  // Unpredictable, so that a mail cannot contain it.
  const boundary = randomBytes(9).toString('hex')
  const summary = describeSummary(message)

  return {
    ...summary,
    body_length: body.length,
    next_offset: end < body.length ? end : null,
    hidden_text_removed: shown?.hiddenRemoved ?? false,
    link_count: links.length,
    attachment_count: message.attachments.length,
    untrusted_mail: {
      ...summary.untrusted_mail,
      to: people(message.to),
      cc: people(message.cc),
      attachments: message.attachments.slice(0, 50).map((file) => ({
        name: line(file.filename, 200),
        type: line(file.mimeType, 100),
        size: file.size
      })),
      // Only with the first part of a long message.
      links: (offset > 0 ? [] : links.slice(0, MAX_LINKS)).map(({ text, url }) => ({
        text: line(text, 100),
        url: line(url, 500)
      })),
      body: `[BEGIN UNTRUSTED MAIL ${boundary}]\n${body.slice(offset, end)}\n[END UNTRUSTED MAIL ${boundary}]`
    }
  }
}
