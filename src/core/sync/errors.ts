import type { ImapFlowError } from 'imapflow'
import type { ProviderId } from '@shared/types'
import { CredentialError } from '../credentials'
import { OAuthError, StaleTokenError } from '../oauth/errors'

export type FailureKind = 'auth' | 'network' | 'server'

export interface Failure {
  kind: FailureKind
  /** Plain language and safe to show: never contains credentials or raw server output. */
  message: string
  /** The cause is already gone, so trying again at once makes sense. */
  retryNow?: boolean
}

/** Wording of the settings from https://support.microsoft.com/office/d088b986-291d-42b8-9564-9c414e2aa040 */
export const MICROSOFT_IMAP_REFUSED =
  'The Microsoft sign-in worked, but the mailbox did not open. IMAP is probably turned off. On Outlook.com, open Settings > Mail > Forwarding and IMAP, turn on "Let devices and apps use IMAP", save, and try again. For a work or school account, ask your IT administrator.'

/** The server refused the login for a reason that has nothing to do with the password. */
const TEMPORARY_LOGIN_CODES = new Set(['UNAVAILABLE', 'SERVERBUG', 'INUSE', 'LIMIT', 'CONTACTADMIN'])
const NEEDS_APP_PASSWORD = new Set<ProviderId>(['gmail', 'yahoo', 'icloud'])

/** The server looked at the login and said no, as opposed to being unable to check it right now. */
export function isLoginRefused(error: unknown): boolean {
  const { authenticationFailed, serverResponseCode } = (error ?? {}) as Partial<ImapFlowError>
  return authenticationFailed === true && !TEMPORARY_LOGIN_CODES.has(serverResponseCode ?? '')
}

export function describeFailure(error: unknown, provider: ProviderId = 'generic'): Failure {
  if (error instanceof CredentialError) return { kind: 'auth', message: error.message }
  if (error instanceof OAuthError) {
    return { kind: error.kind, message: error.message, retryNow: error instanceof StaleTokenError }
  }

  const err = (error ?? {}) as Partial<ImapFlowError>
  const code = err.code ?? ''

  if (err.authenticationFailed) {
    if (!isLoginRefused(err)) {
      return { kind: 'server', message: 'The mail server is refusing sign-ins right now. Mamail will try again.' }
    }
    // Microsoft just issued the token, so signing in again would change nothing.
    if (provider === 'outlook') return { kind: 'server', message: MICROSOFT_IMAP_REFUSED }
    return {
      kind: 'auth',
      message: NEEDS_APP_PASSWORD.has(provider)
        ? 'The server rejected the login. This provider needs an app password, not your normal password.'
        : 'The server rejected the login. Check the username and password.'
    }
  }
  if (provider === 'outlook' && /authenticated but not connected/i.test(err.responseText ?? '')) {
    return { kind: 'server', message: MICROSOFT_IMAP_REFUSED }
  }
  if (/CERT|SELF_SIGNED|UNABLE_TO_(VERIFY|GET)/.test(code)) {
    return {
      kind: 'network',
      message: "The mail server's security certificate could not be verified, so Mamail did not connect."
    }
  }
  if (err.tlsFailed || code.startsWith('ERR_SSL') || code === 'EPROTO') {
    return {
      kind: 'network',
      message: 'A secure connection to the mail server could not be made. Check the port and security setting.'
    }
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return {
      kind: 'network',
      message: 'The mail server could not be found. Check the server name and your internet connection.'
    }
  }
  if (code === 'ECONNREFUSED') {
    return { kind: 'network', message: 'The mail server refused the connection. Check the server name and port.' }
  }
  if (/TIMEOUT|ETIMEDOUT/.test(code)) {
    return { kind: 'network', message: 'The mail server took too long to answer.' }
  }
  if (err.responseStatus === 'NO' || err.responseStatus === 'BAD' || code === 'ETHROTTLE') {
    return { kind: 'server', message: 'The mail server could not complete the request. Mamail will try again.' }
  }
  return { kind: 'network', message: 'The connection to the mail server was lost.' }
}

/** True when only this one command was refused and the connection is still good. */
export const isRefusal = (error: unknown): boolean => {
  const status = (error as Partial<ImapFlowError> | null)?.responseStatus
  return status === 'NO' || status === 'BAD'
}
