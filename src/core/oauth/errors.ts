export type OAuthFailureKind = 'auth' | 'network' | 'server'

/** The message is plain language and never contains tokens, codes or raw server output. */
export class OAuthError extends Error {
  constructor(
    /** Only 'auth' means that the user has to sign in again. */
    readonly kind: OAuthFailureKind,
    message: string
  ) {
    super(message)
    this.name = 'OAuthError'
  }
}

/** The mail server refused an access token from the cache. A new one is worth an immediate try. */
export class StaleTokenError extends OAuthError {
  constructor() {
    super('server', 'The Microsoft sign-in had to be renewed. Try again.')
    this.name = 'StaleTokenError'
  }
}

export class SignInCancelled extends Error {}

export const NOT_SET_UP = 'Microsoft sign-in is not set up in this version of Mamail yet.'
export const SIGN_IN_AGAIN = 'Microsoft needs you to sign in again.'
export const SIGN_IN_TO_SEND =
  'Microsoft has not allowed Mamail to send from this account yet. Sign in again to allow it.'

const ADMIN_APPROVAL =
  'Your organization has to approve Mamail before you can use it with this account. Ask your IT administrator to allow it, then sign in again.'
const DECLINED =
  'Microsoft did not get your permission, so nothing was changed. Mamail needs it to read your mail. Try again and choose Accept.'
const BLOCKED =
  "Your organization's security rules blocked this sign-in. Ask your IT administrator whether Mamail can be allowed."
const NOT_ASSIGNED =
  'Your organization has not given your account access to Mamail. Ask your IT administrator.'
const MISCONFIGURED =
  'Microsoft did not accept the way Mamail is registered. This is a problem with Mamail, not with your account.'
export const NO_PUBLIC_CLIENT =
  'Microsoft did not accept the sign-in with a code. Whoever set up this Mamail server has to turn on "Allow public client flows" in its Microsoft app registration.'
const TEMPORARY = 'Microsoft sign-in is not available right now. Try again in a few minutes.'

/** https://learn.microsoft.com/entra/identity-platform/reference-error-codes */
const BY_CODE = new Map<number, string>([
  ...[65001, 90093, 90094, 90095, 900941].map((code) => [code, ADMIN_APPROVAL] as const),
  [65004, DECLINED],
  [50105, NOT_ASSIGNED],
  ...[53000, 53001, 53002, 53003, 53004].map((code) => [code, BLOCKED] as const),
  ...[50011, 50194, 65005, 650056, 700016, 7000218].map((code) => [code, MISCONFIGURED] as const),
  [90033, TEMPORARY]
])

const NEEDS_USER = new Set(['invalid_grant', 'interaction_required', 'consent_required', 'login_required'])

export interface OAuthErrorAnswer {
  error: string
  description?: string | undefined
  codes?: number[] | undefined
}

/** Explains an error answer of the authorize or the token endpoint. The raw text only picks the message. */
export function describeOAuthError({ error, description = '', codes = [] }: OAuthErrorAnswer): OAuthError {
  const all = [...codes, ...[...description.matchAll(/AADSTS(\d{4,8})/g)].map((match) => Number(match[1]))]
  const known = all.map((code) => BY_CODE.get(code)).find((message) => message !== undefined)

  if (error === 'server_error' || error === 'temporarily_unavailable') return new OAuthError('server', known ?? TEMPORARY)
  if (NEEDS_USER.has(error)) return new OAuthError('auth', known ?? SIGN_IN_AGAIN)
  if (known) return new OAuthError('server', known)
  if (error === 'access_denied') return new OAuthError('server', DECLINED)
  if (['unauthorized_client', 'invalid_client', 'invalid_scope', 'invalid_request', 'invalid_resource'].includes(error)) {
    return new OAuthError('server', MISCONFIGURED)
  }
  return new OAuthError('server', 'Microsoft could not complete the sign-in. Try again.')
}
