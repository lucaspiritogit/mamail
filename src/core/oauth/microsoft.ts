import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { microsoftIssuer, REFRESH_SCOPES, SIGN_IN_SCOPES, type MicrosoftConfig, type TokenUse } from './config'
import {
  describeOAuthError,
  NO_PUBLIC_CLIENT,
  NOT_SET_UP,
  OAuthError,
  SIGN_IN_TO_SEND,
  SignInCancelled,
  type OAuthErrorAnswer
} from './errors'
import { openLoopback, sameSecret } from './loopback'

const REQUEST_TIMEOUT = 20_000
const CLOCK_SKEW = 5 * 60_000

export interface TokenSet {
  accessToken: string
  /** Epoch milliseconds. */
  expiresAt: number
  refreshToken: string | null
}

export interface Identity {
  /** Stays the same when the user renames the account. Names and addresses do not. */
  id: string
  /** What Microsoft calls this account. For display only; can be a phone number. */
  name: string
  /** The sign-in name and the contact address, as far as they are email addresses. */
  addresses: string[]
}

export interface SignedIn {
  identity: Identity
  tokens: TokenSet & { refreshToken: string }
  /** False when Microsoft left out the permission to send. Reading works without it. */
  canSend: boolean
}

type Json = Record<string, unknown>

const asObject = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null
const asText = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)

function parseJson(text: string): Json | null {
  try {
    return asObject(JSON.parse(text))
  } catch {
    return null
  }
}

/** Sends one request to Microsoft. The answer is trusted because it comes over verified TLS. */
async function request(
  config: MicrosoftConfig,
  endpoint: string,
  form: Record<string, string>,
  signal: AbortSignal
): Promise<{ body: Json } | { refused: OAuthErrorAnswer }> {
  if (!config.clientId) throw new OAuthError('server', NOT_SET_UP)
  let response: Response
  let text: string
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { accept: 'application/json' },
      body: new URLSearchParams({ client_id: config.clientId, ...form }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)])
    })
    text = await response.text()
  } catch {
    if (signal.aborted) throw new SignInCancelled()
    throw new OAuthError('network', 'Microsoft could not be reached. Check your internet connection.')
  }
  const body = parseJson(text)
  if (response.ok && body) return { body }
  const error = asText(body?.error)
  // A proxy or a Wi-Fi login page can answer too, which says nothing about the sign-in.
  if (response.status >= 500 || response.status === 429 || !body || !error) {
    throw new OAuthError('server', 'Microsoft sign-in is not available right now. Mamail will try again.')
  }
  return {
    refused: {
      error,
      description: asText(body.error_description) ?? undefined,
      codes: Array.isArray(body.error_codes) ? body.error_codes.filter((code) => typeof code === 'number') : undefined
    }
  }
}

async function requestTokens(config: MicrosoftConfig, form: Record<string, string>, signal: AbortSignal): Promise<Json> {
  const answer = await request(config, config.endpoints.token, form, signal)
  if ('refused' in answer) throw describeOAuthError(answer.refused)
  return answer.body
}

/** An answer that does not name its permissions has all that were asked for (RFC 6749 5.1). */
const allows = (body: Json, permission: 'IMAP.AccessAsUser.All' | 'SMTP.Send'): boolean => {
  const scope = asText(body.scope)?.toLowerCase()
  return !scope || scope.split(/\s+/).some((entry) => entry.endsWith(permission.toLowerCase()))
}

function toTokens(body: Json): TokenSet {
  const accessToken = asText(body.access_token)
  if (!accessToken) throw new OAuthError('server', 'Microsoft sent an incomplete answer. Try again.')
  const seconds = Number(body.expires_in)
  return {
    accessToken,
    expiresAt: Date.now() + (seconds > 0 && Number.isFinite(seconds) ? seconds : 3600) * 1000,
    refreshToken: asText(body.refresh_token)
  }
}

export const refreshTokens = async (
  config: MicrosoftConfig,
  refreshToken: string,
  use: TokenUse,
  signal: AbortSignal
): Promise<TokenSet> => {
  const body = await requestTokens(
    config,
    { scope: REFRESH_SCOPES[use], grant_type: 'refresh_token', refresh_token: refreshToken },
    signal
  )
  if (use === 'smtp' && !allows(body, 'SMTP.Send')) throw new OAuthError('auth', SIGN_IN_TO_SEND)
  return toTokens(body)
}

const isAddress = (value: string | null): value is string =>
  value !== null && value.length <= 320 && /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+\.[^\s@\u0000-\u001f\u007f]+$/.test(value)

/**
 * Reads an ID token that came directly from the token endpoint. The TLS connection vouches for it
 * (OpenID Connect Core 3.1.3.7), so the signature is not checked, but it must be meant for this sign-in.
 *
 * nonce is null for the sign-in with a code, where no request could carry one. A nonce ties a token to
 * the browser session that started the sign-in; there the device code does it. Only this process knows
 * the device code, and the token is the direct answer to it. Everything else is checked the same way.
 */
export function readIdToken(token: string | null, clientId: string, nonce: string | null, now = Date.now()): Identity {
  const invalid = new OAuthError('server', 'Microsoft sent an answer that does not belong to this sign-in. Try again.')
  const claims = parseJson(Buffer.from(token?.split('.')[1] ?? '', 'base64url').toString('utf8'))
  if (!claims) throw invalid
  const tenant = asText(claims.tid)
  const user = asText(claims.oid) ?? asText(claims.sub)
  if (claims.aud !== clientId || !tenant || !user || claims.iss !== microsoftIssuer(tenant)) throw invalid
  if (nonce !== null && !sameSecret(asText(claims.nonce) ?? '', nonce)) throw invalid
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now - CLOCK_SKEW) {
    throw new OAuthError('server', "The sign-in from Microsoft is already out of date. Check that your computer's clock is right.")
  }
  const username = asText(claims.preferred_username)
  const addresses = [username, asText(claims.email)].filter(isAddress)
  return {
    id: `${tenant}:${user}`,
    name: (username ?? addresses[0] ?? 'another account').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 320),
    addresses: addresses.filter(
      (address, index) => addresses.findIndex((other) => other.toLowerCase() === address.toLowerCase()) === index
    )
  }
}

export interface AuthorizeOptions {
  /** Prefills the sign-in page. */
  loginHint: string
  /** Shows the account list instead, for when the browser picked the wrong account. */
  chooseAccount: boolean
}

function toSignedIn(body: Json, config: MicrosoftConfig, nonce: string | null): SignedIn {
  const identity = readIdToken(asText(body.id_token), config.clientId, nonce)
  const tokens = toTokens(body)
  if (!tokens.refreshToken || !allows(body, 'IMAP.AccessAsUser.All')) {
    throw new OAuthError('server', 'Microsoft did not give Mamail permission to read this mailbox. Try again and accept every permission.')
  }
  return { identity, tokens: { ...tokens, refreshToken: tokens.refreshToken }, canSend: allows(body, 'SMTP.Send') }
}

/** Opens Microsoft's sign-in and waits for the user to finish there. */
export function authorize(config: MicrosoftConfig, options: AuthorizeOptions, signal: AbortSignal): Promise<SignedIn> {
  return config.onDeviceCode
    ? authorizeWithCode(config, config.onDeviceCode, signal)
    : authorizeInBrowser(config, options, signal)
}

const MAX_CODE_LIFETIME = 15 * 60
const MAX_POLL_INTERVAL = 60

const TOO_LATE = 'The sign-in was not finished in time, so it was stopped. Try again.'

const seconds = (value: unknown, fallback: number, max: number): number =>
  typeof value === 'number' && value > 0 ? Math.min(value, max) : fallback

/**
 * Device authorization flow (RFC 8628) for a server. Microsoft offers no way to suggest an account
 * here; whether the right one signed in is checked afterwards, as in the other flow.
 * https://learn.microsoft.com/entra/identity-platform/v2-oauth2-device-code
 */
async function authorizeWithCode(
  config: MicrosoftConfig,
  showCode: NonNullable<MicrosoftConfig['onDeviceCode']>,
  signal: AbortSignal
): Promise<SignedIn> {
  const explain = (refused: OAuthErrorAnswer): OAuthError =>
    refused.codes?.includes(7000218) || ['invalid_client', 'unauthorized_client'].includes(refused.error)
      ? new OAuthError('server', NO_PUBLIC_CLIENT)
      : describeOAuthError(refused)

  const started = await request(config, config.endpoints.deviceCode, { scope: SIGN_IN_SCOPES }, signal)
  if ('refused' in started) throw explain(started.refused)
  const deviceCode = asText(started.body.device_code)
  const userCode = asText(started.body.user_code)
  const verificationUrl = asText(started.body.verification_uri)
  if (!deviceCode || !userCode || !verificationUrl || !URL.canParse(verificationUrl) || new URL(verificationUrl).protocol !== 'https:') {
    throw new OAuthError('server', 'Microsoft sent an incomplete answer. Try again.')
  }
  const deadline = Date.now() + seconds(started.body.expires_in, MAX_CODE_LIFETIME, MAX_CODE_LIFETIME) * 1000
  let interval = seconds(started.body.interval, 5, MAX_POLL_INTERVAL)
  showCode({ userCode, verificationUrl })

  for (;;) {
    try {
      await sleep(interval * 1000, undefined, { signal })
    } catch {
      throw new SignInCancelled()
    }
    if (Date.now() >= deadline) throw new OAuthError('server', TOO_LATE)
    let answer: Awaited<ReturnType<typeof request>>
    try {
      answer = await request(
        config,
        config.endpoints.token,
        { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode },
        signal
      )
    } catch (error) {
      if (!(error instanceof OAuthError)) throw error
      // Microsoft could not be reached. The code is still valid, so ask again, but less often.
      interval = Math.min(interval * 2, MAX_POLL_INTERVAL)
      continue
    }
    if ('body' in answer) return toSignedIn(answer.body, config, null)
    const { error } = answer.refused
    if (error === 'authorization_pending') continue
    if (error === 'slow_down') interval = Math.min(interval + 5, MAX_POLL_INTERVAL)
    else if (error === 'expired_token') throw new OAuthError('server', TOO_LATE)
    else if (error === 'authorization_declined') throw describeOAuthError({ ...answer.refused, error: 'access_denied' })
    else throw explain(answer.refused)
  }
}

/** Authorization code flow with PKCE for a public client, in the system browser. */
async function authorizeInBrowser(
  config: MicrosoftConfig,
  { loginHint, chooseAccount }: AuthorizeOptions,
  signal: AbortSignal
): Promise<SignedIn> {
  if (!config.clientId) throw new OAuthError('server', NOT_SET_UP)
  const [verifier, state, nonce] = [0, 1, 2].map(() => randomBytes(32).toString('base64url')) as [string, string, string]
  const loopback = await openLoopback(state, config.timeoutMs, signal)
  try {
    const url = new URL(config.endpoints.authorize)
    url.search = new URLSearchParams({
      client_id: config.clientId,
      response_type: 'code',
      response_mode: 'query',
      redirect_uri: loopback.redirectUri,
      scope: SIGN_IN_SCOPES,
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      // Microsoft does not allow both.
      ...(chooseAccount ? { prompt: 'select_account' } : { login_hint: loginHint })
    }).toString()
    try {
      await config.openBrowser(url.href)
    } catch {
      throw new OAuthError('server', 'Your web browser could not be opened. Check that a default browser is set.')
    }

    const answer = await loopback.answer
    if (answer.error) {
      throw describeOAuthError({ error: answer.error, description: answer.description ?? undefined })
    }
    const body = await requestTokens(
      config,
      {
        scope: SIGN_IN_SCOPES,
        grant_type: 'authorization_code',
        code: answer.code!,
        redirect_uri: loopback.redirectUri,
        code_verifier: verifier
      },
      signal
    )
    return toSignedIn(body, config, nonce)
  } finally {
    loopback.close()
  }
}
