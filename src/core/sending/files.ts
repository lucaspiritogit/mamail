import { MAX_ATTACHMENT_BYTES } from '@shared/types'
import { UserError } from '../user-error'
import { oneLine } from './addresses'

export const MAX_ATTACHMENTS = 50
const MAX_FILENAME = 200

/** The last part of a path, on one line, and never empty. */
export function safeFilename(name: string): string {
  const clean = oneLine(name.split(/[/\\]/).pop()!)
  if (clean.length <= MAX_FILENAME) return /^\.*$/.test(clean) ? 'attachment' : clean
  const extension = /\.[^.\s]{1,10}$/.exec(clean)?.[0] ?? ''
  return clean.slice(0, MAX_FILENAME - extension.length) + extension
}

/** A plain type without parameters. Browsers leave it empty when they do not know a file. */
export const safeMimeType = (type: string): string =>
  /^[a-z0-9][\w!#$&^.+-]{0,60}\/[a-z0-9][\w!#$&^.+-]{0,100}(?=$|\s*;)/i.exec(type)?.[0].toLowerCase() ?? 'application/octet-stream'

const megabytes = (bytes: number): string => `${Math.ceil(bytes / 1024 / 1024)} MB`

export function checkAttachments(files: { size: number }[]): void {
  if (files.length > MAX_ATTACHMENTS) throw new UserError(`A mail can have at most ${MAX_ATTACHMENTS} attachments.`)
  const total = files.reduce((sum, { size }) => sum + size, 0)
  if (total > MAX_ATTACHMENT_BYTES) {
    throw new UserError(
      `The attachments are too large: ${megabytes(total)} together, and a mail can take ${megabytes(MAX_ATTACHMENT_BYTES)}.`
    )
  }
}
