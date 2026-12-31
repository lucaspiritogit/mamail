import type { ProviderId } from '@shared/types'
import { CredentialError } from '../credentials'
import { OAuthError, SignInCancelled } from '../oauth/errors'
import { describeFailure } from '../sync/errors'
import { UserError } from '../user-error'
import { RecipientsRefusedError, type RefusedRecipient } from './smtp'

export const NOT_SENT = 'This mail was not sent.'
export const UNCONFIRMED =
  'The connection was lost at the end, so Mamail does not know whether this mail was sent. Look in your Sent folder or ask the recipient before you send it again.'
export const INTERRUPTED =
  'Mamail stopped while it was sending this mail, so it does not know whether it was sent. Look in your Sent folder or ask the recipient before you send it again.'
export const CLOSED = `${NOT_SENT} Mamail was closed before that.`

interface SmtpFailure {
  code?: string
  originalCode?: string
  command?: string
  response?: string
  responseCode?: number
}

export interface SendingAccount {
  provider: ProviderId
  email: string
  /** An Outlook.com or other personal account, which has no organization behind it. */
  personal: boolean
}

const SMTP_OFF_WORK =
  'Your organization has turned off sending from mail apps. Ask your IT administrator to turn on "Authenticated SMTP" for your mailbox.'
const SMTP_OFF_PERSONAL =
  'Microsoft did not let Mamail send from this mailbox. Open Outlook.com in your browser, check whether Microsoft asks you to confirm your account, and try again.'
const NEEDS_APP_PASSWORD = new Set<ProviderId>(['gmail', 'yahoo', 'icloud'])

/** 535 5.7.139 stands for several rules of an organization, most often that SMTP is turned off. */
const isTurnedOff = (response: string): boolean => /5\.7\.139|SmtpClientAuthentication is disabled/i.test(response)

/** The server looked at the login and said no. */
export const isSmtpLoginRefused = (error: unknown): boolean => {
  const { code, responseCode = 0, response = '' } = (error ?? {}) as SmtpFailure
  return code === 'EAUTH' && responseCode >= 500 && !isTurnedOff(response)
}

function describeRefused(refused: RefusedRecipient[]): string {
  const names = refused.slice(0, 5).map(({ address }) => address)
  const more = refused.length - names.length
  const who = names.join(', ') + (more > 0 ? ` and ${more} more` : '')
  const it = refused.length === 1 ? 'this address' : 'these addresses'
  return refused.every(({ code = 0 }) => code < 500)
    ? `The mail server does not accept mail for ${who} right now. Nobody got the mail. Try again later.`
    : `The mail server refused ${who}. Nobody got the mail. Check or remove ${it}.`
}

/** Plain language and safe to show: never contains credentials or raw server output. */
export function describeSendFailure(error: unknown, { provider, email, personal }: SendingAccount): string {
  if (error instanceof UserError || error instanceof CredentialError || error instanceof OAuthError) return error.message
  if (error instanceof SignInCancelled) return 'The sign-in of this account has just changed. Try again.'
  if (error instanceof RecipientsRefusedError) return describeRefused(error.refused)

  const { code = '', originalCode, command, response = '', responseCode = 0 } = (error ?? {}) as SmtpFailure
  const temporary = responseCode >= 400 && responseCode < 500

  if (code === 'EAUTH') {
    if (provider === 'outlook') {
      if (isTurnedOff(response) || !temporary) return personal ? SMTP_OFF_PERSONAL : SMTP_OFF_WORK
    }
    if (temporary) return 'The mail server is refusing sign-ins right now. Try again later.'
    return NEEDS_APP_PASSWORD.has(provider)
      ? 'The server for sending rejected the login. This provider needs an app password, not your normal password.'
      : 'The server for sending rejected the login. Check the server for sending and the password of this account.'
  }
  if (code === 'EMESSAGE' && !responseCode) return 'It is larger than the mail server allows. Remove an attachment.'
  if (responseCode === 552 || (responseCode === 523 && command === 'MAIL FROM')) {
    return 'The mail server says that it is too large or that the mailbox is full. Remove an attachment and try again.'
  }
  if (code === 'EMESSAGE' || code === 'EENVELOPE') {
    if (temporary) return 'The mail server does not accept mail from this account right now. Try again later.'
    if (command === 'MAIL FROM') return `The mail server does not allow this account to send as ${email}.`
    return 'The mail server refused it, for example because it looks like spam or because of an attachment.'
  }
  if (code === 'ETLS') {
    return 'The server for sending does not offer a secure connection on this port. Check the port and the security setting.'
  }
  if (responseCode) return 'The server for sending refused the connection. Try again later.'
  const { message } = describeFailure({ code: originalCode ?? code })
  return message.replaceAll('The mail server', 'The server for sending').replaceAll('the mail server', 'the server for sending')
}
