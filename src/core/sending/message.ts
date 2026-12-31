import { randomUUID } from 'node:crypto'
import MailComposer from 'nodemailer/lib/mail-composer'
import type { EmailAddress } from '@shared/types'
import type { NewAttachment, Threading } from '../db/draft-store'

export interface OutgoingMail extends Threading {
  messageId: string
  from: EmailAddress
  to: EmailAddress[]
  cc: EmailAddress[]
  subject: string
  text: string
  attachments: NewAttachment[]
}

/** Says nothing about this computer. */
export const newMessageId = (sender: string): string => `<${randomUUID()}@${sender.slice(sender.lastIndexOf('@') + 1)}>`

/** The exact bytes that are sent and kept in Sent. Bcc is not part of them: it is only in the envelope. */
export function buildMessage(mail: OutgoingMail): Promise<Buffer> {
  const { inReplyTo, references } = mail
  return new MailComposer({
    messageId: mail.messageId,
    date: new Date(),
    from: mail.from,
    // Only Bcc: the header that mail programs use for that.
    to: mail.to.length + mail.cc.length > 0 ? mail.to : 'undisclosed-recipients:;',
    cc: mail.cc,
    subject: mail.subject,
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(references.length > 0 ? { references } : {}),
    text: mail.text,
    // Survives every server and keeps long lines and quotes as they are.
    encoding: 'quoted-printable',
    newline: 'win',
    attachments: mail.attachments.map(({ filename, mimeType, data }) => ({
      filename,
      // Parts of these types may not be encoded, so they would not arrive unchanged.
      contentType: /^(message|multipart)\//i.test(mimeType) ? 'application/octet-stream' : mimeType,
      contentDisposition: 'attachment',
      contentTransferEncoding: 'base64',
      content: data
    })),
    disableFileAccess: true,
    disableUrlAccess: true
  })
    .compile()
    .build()
}
