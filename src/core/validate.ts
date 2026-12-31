import {
  MAX_ATTACHMENT_BYTES,
  type AddAccountInput,
  type AddDraftAttachmentInput,
  type ApplyActionInput,
  type CreateDraftInput,
  type MessageAction,
  type MessageCursor,
  type MessageQuery,
  type MessageView,
  type MicrosoftSignInInput,
  type ProviderId,
  type RemoveDraftAttachmentInput,
  type SaveDraftInput,
  type SearchInput,
  type ServerSettings,
  type SignInAgainInput,
  type UpdatePasswordInput,
  type UpdateSendingInput
} from '@shared/types'
import { normalizeHostname } from './hostname'
import { UserError } from './user-error'

const PROVIDERS: ProviderId[] = ['gmail', 'hostinger', 'titan', 'yahoo', 'icloud', 'outlook', 'generic']
const MAX_PAGE = 500
const MAX_ACTION_MESSAGES = 200
/** The texts of a draft together, as they travel to a server. Has to stay below MAX_API_BODY in src/server/app.ts. */
export const MAX_DRAFT_BYTES = 240 * 1024
export const MAX_ATTACHMENT_BASE64 = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4
/** Control characters have no place in any of these values and could be used to inject commands. */
const CONTROL = /[\u0000-\u001f\u007f]/

const invalid = (what: string): UserError => new UserError(`Invalid ${what}.`)

function object(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(what)
  return value as Record<string, unknown>
}

function text(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || value.length > max || CONTROL.test(value)) throw invalid(what)
  return value
}

function filled(value: unknown, what: string, max: number): string {
  const result = text(value, what, max).trim()
  if (!result) throw new UserError(`Enter the ${what}.`)
  return result
}

export function id(value: unknown, what = 'id'): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalid(what)
  return value
}

export const optionalId = (value: unknown): number | undefined => (value === undefined ? undefined : id(value))

export function email(value: unknown): string {
  const address = filled(value, 'email address', 320)
  const at = address.lastIndexOf('@')
  if (at < 1 || /\s/.test(address) || !normalizeHostname(address.slice(at + 1))) {
    throw new UserError('Enter a valid email address.')
  }
  return address
}

function server(value: unknown, what: string): ServerSettings {
  const input = object(value, `${what} settings`)
  const host = normalizeHostname(filled(input.host, `${what} server`, 253))
  if (!host) throw new UserError(`The ${what} server name is not valid.`)
  const { port, secure } = input
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UserError(`The ${what} port must be a number between 1 and 65535.`)
  }
  if (typeof secure !== 'boolean') throw invalid(`${what} security setting`)
  return { host, port, secure }
}

function password(value: unknown): string {
  const secret = text(value, 'password', 1024)
  if (!secret) throw new UserError('Enter the password.')
  return secret
}

function flag(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') throw invalid(what)
  return value
}

export function microsoftSignInInput(value: unknown): MicrosoftSignInInput {
  const input = object(value, 'sign-in')
  return {
    email: email(input.email),
    label: text(input.label, 'label', 100).trim(),
    chooseAccount: flag(input.chooseAccount, 'sign-in')
  }
}

export function signInAgainInput(value: unknown): SignInAgainInput {
  const input = object(value, 'sign-in')
  return { accountId: id(input.accountId), chooseAccount: flag(input.chooseAccount, 'sign-in') }
}

export function updatePasswordInput(value: unknown): UpdatePasswordInput {
  const input = object(value, 'password')
  return { accountId: id(input.accountId), password: password(input.password) }
}

/** Builds a new object, so nothing unexpected gets through to the engine. */
export function addAccountInput(value: unknown): AddAccountInput {
  const input = object(value, 'account')
  const address = email(input.email)
  if (!PROVIDERS.includes(input.provider as ProviderId)) throw invalid('provider')
  if (input.provider === 'outlook') {
    throw new UserError('Microsoft accounts need "Sign in with Microsoft" instead of a password.')
  }
  const secret = password(input.password)
  return {
    email: address,
    label: text(input.label, 'label', 100).trim() || address,
    username: filled(input.username, 'username', 320),
    // Google shows app passwords in groups of four, and the spaces are not part of them.
    password: input.provider === 'gmail' ? secret.replace(/\s/g, '') : secret,
    provider: input.provider as ProviderId,
    imap: server(input.imap, 'IMAP'),
    smtp: input.smtp === null || input.smtp === undefined ? null : server(input.smtp, 'SMTP')
  }
}

function view(value: unknown): MessageView {
  const input = object(value, 'view')
  if (input.kind === 'folder') return { kind: 'folder', folderId: id(input.folderId, 'folder') }
  const { filter } = input
  if (input.kind === 'unified' && (filter === 'all' || filter === 'unread' || filter === 'flagged')) {
    return { kind: 'unified', filter }
  }
  throw invalid('view')
}

function page(input: Record<string, unknown>): { limit: number; before?: MessageCursor } {
  const { limit } = input
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) throw invalid('page size')
  const result = { limit: Math.min(limit, MAX_PAGE) }
  if (input.before === undefined || input.before === null) return result
  const before = object(input.before, 'position')
  if (typeof before.date !== 'number' || !Number.isSafeInteger(before.date)) throw invalid('position')
  return { ...result, before: { date: before.date, id: id(before.id, 'position') } }
}

export function messageQuery(value: unknown): MessageQuery {
  const input = object(value, 'query')
  return { view: view(input.view), ...page(input) }
}

export function searchInput(value: unknown): SearchInput {
  const input = object(value, 'search')
  // Pasted text can contain line breaks and tabs, which only separate words here.
  const words = typeof input.text === 'string' ? input.text.replace(/\s/g, ' ') : input.text
  const accountId = optionalId(input.accountId)
  return {
    text: filled(words, 'search text', 200),
    ...(accountId === undefined ? {} : { accountId }),
    ...page(input)
  }
}

function action(value: unknown): MessageAction {
  const input = object(value, 'action')
  switch (input.kind) {
    case 'mark-read':
    case 'mark-unread':
    case 'star':
    case 'unstar':
    case 'archive':
    case 'trash':
      return { kind: input.kind }
    case 'move':
      return { kind: 'move', folderId: id(input.folderId, 'folder') }
    default:
      throw invalid('action')
  }
}

export function applyActionInput(value: unknown): ApplyActionInput {
  const input = object(value, 'action')
  const { messageIds } = input
  if (!Array.isArray(messageIds) || messageIds.length === 0) throw new UserError('Choose at least one message.')
  if (messageIds.length > MAX_ACTION_MESSAGES) {
    throw new UserError(`Choose at most ${MAX_ACTION_MESSAGES} messages at once.`)
  }
  return {
    messageIds: [...new Set(messageIds.map((entry) => id(entry, 'message')))],
    action: action(input.action)
  }
}

export function createDraftInput(value: unknown): CreateDraftInput {
  const input = object(value, 'draft')
  switch (input.kind) {
    case 'new':
      return { kind: 'new', accountId: id(input.accountId, 'account') }
    case 'reply':
    case 'reply-all':
    case 'forward':
      return { kind: input.kind, messageId: id(input.messageId, 'message') }
    default:
      throw invalid('draft')
  }
}

export function saveDraftInput(value: unknown): SaveDraftInput {
  const input = object(value, 'draft')
  const typed = (field: 'to' | 'cc' | 'bcc' | 'subject' | 'text'): string => {
    const entry = input[field]
    if (typeof entry !== 'string') throw invalid('draft')
    return entry
  }
  // Pasted text brings control characters along. They are dropped, so that saving never fails because of them.
  const line = (field: 'to' | 'cc' | 'bcc' | 'subject', lineBreak: string): string =>
    typed(field).replace(/[\r\n]+/g, lineBreak).replace(/[\u0000-\u001f\u007f]/g, ' ')
  const texts = {
    to: line('to', ', '),
    cc: line('cc', ', '),
    bcc: line('bcc', ', '),
    subject: line('subject', ' '),
    text: typed('text').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
  }
  if (Buffer.byteLength(JSON.stringify(texts)) > MAX_DRAFT_BYTES) {
    throw new UserError('This mail is too long to save. Shorten the text, or send it as an attachment.')
  }
  if (texts.subject.length > 1000) throw new UserError('This subject is too long. Shorten it.')
  return { id: id(input.id, 'draft'), accountId: id(input.accountId, 'account'), ...texts }
}

export function addDraftAttachmentInput(value: unknown): AddDraftAttachmentInput {
  const input = object(value, 'attachment')
  const { filename, mimeType, data } = input
  if (typeof filename !== 'string' || filename.length > 4096) throw invalid('attachment name')
  if (typeof mimeType !== 'string' || mimeType.length > 1024) throw invalid('attachment type')
  if (typeof data !== 'string') throw invalid('attachment')
  if (data.length > MAX_ATTACHMENT_BASE64) {
    throw new UserError(`This file is too large. All attachments together can have ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`)
  }
  return { draftId: id(input.draftId, 'draft'), filename, mimeType, data }
}

export function removeDraftAttachmentInput(value: unknown): RemoveDraftAttachmentInput {
  const input = object(value, 'attachment')
  return { draftId: id(input.draftId, 'draft'), attachmentId: id(input.attachmentId, 'attachment') }
}

export function recipientText(value: unknown): string {
  if (typeof value !== 'string' || value.length > 1000) throw invalid('search text')
  return value
}

export function updateSendingInput(value: unknown): UpdateSendingInput {
  const input = object(value, 'sending')
  return {
    accountId: id(input.accountId, 'account'),
    senderName: text(input.senderName, 'name', 100).trim(),
    smtp: input.smtp === null ? null : server(input.smtp, 'SMTP')
  }
}

export function externalUrl(value: unknown): string {
  let url: URL
  try {
    url = new URL(text(value, 'link', 8192))
  } catch {
    throw invalid('link')
  }
  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) {
    throw new UserError('Only web and email links can be opened.')
  }
  return url.href
}
