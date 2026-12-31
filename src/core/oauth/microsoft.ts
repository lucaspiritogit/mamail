import { createHash, randomBytes } from 'node:crypto'
import { MICROSOFT_SCOPES, microsoftIssuer, type MicrosoftConfig } from './config'
import { describeOAuthError, NOT_SET_UP, OAuthError, SignInCancelled } from './errors'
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

/** Sends one request to the token endpoint. Its answer is trusted because it comes over verified TLS. */
async function post(config: MicrosoftConfig, form: Record<string, string>, signal: AbortSignal): Promise<Json> {
  if (!config.clientId) throw new OAuthError('server', NOT_SET_UP)
  let response: Response
  let text: string
  try {
    response = await fetch(config.endpoints.token, {
      method: 'POST',
      redirect: 'error',
      headers: { accept: 'application/json' },
      body: new URLSearchParams({ client_id: config.clientId, scope: MICROSOFT_SCOPES, ...form }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)])
    })
    text = await response.text()
  } catch {
    if (signal.aborted) throw new SignInCancelled()
    throw new OAuthError('network', 'Microsoft could not be reached. Check your internet connection.')
  }
  const body = parseJson(text)
  if (response.ok && body) return body
  const error = asText(body?.error)
  // A proxy or a Wi-Fi login page can answer too, which says nothing about the sign-in.
  if (response.status >= 500 || response.status === 429 || !body || !error) {
    throw new OAuthError('server', 'Microsoft sign-in is not available right now. Mamail will try again.')
  }
  throw describeOAuthError({
    error,
    description: asText(body.error_description) ?? undefined,
    codes: Array.isArray(body.error_codes) ? body.error_codes.filter((code) => typeof code === 'number') : undefined
  })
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
  signal: AbortSignal
): Promise<TokenSet> => toTokens(await post(config, { grant_type: 'refresh_token', refresh_token: refreshToken }, signal))

const isAddress = (value: string | null): value is string =>
  value !== null && value.length <= 320 && /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+\.[^\s@\u0000-\u001f\u007f]+$/.test(value)

/**
 * Reads an ID token that came directly from the token endpoint. The TLS connection vouches for it
 * (OpenID Connect Core 3.1.3.7), so the signature is not checked, but it must be meant for this sign-in.
 */
export function readIdToken(token: string | null, clientId: string, nonce: string, now = Date.now()): Identity {
  const invalid = new OAuthError('server', 'Microsoft sent an answer that does not belong to this sign-in. Try again.')
  const claims = parseJson(Buffer.from(token?.split('.')[1] ?? '', 'base64url').toString('utf8'))
  if (!claims) throw invalid
  const tenant = asText(claims.tid)
  const user = asText(claims.oid) ?? asText(claims.sub)
  if (claims.aud !== clientId || !tenant || !user || claims.iss !== microsoftIssuer(tenant)) throw invalid
  if (!sameSecret(asText(claims.nonce) ?? '', nonce)) throw invalid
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

/** Authorization code flow with PKCE for a public client, in the system browser. */
export async function authorize(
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
      scope: MICROSOFT_SCOPES,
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
    const body = await post(
      config,
      {
        grant_type: 'authorization_code',
        code: answer.code!,
        redirect_uri: loopback.redirectUri,
        code_verifier: verifier
      },
      signal
    )
    const identity = readIdToken(asText(body.id_token), config.clientId, nonce)
    const tokens = toTokens(body)
    const scope = asText(body.scope)
    if (!tokens.refreshToken || (scope && !/IMAP\.AccessAsUser\.All/i.test(scope))) {
      throw new OAuthError('server', 'Microsoft did not give Mamail permission to read this mailbox. Try again and accept every permission.')
    }
    return { identity, tokens: { ...tokens, refreshToken: tokens.refreshToken } }
  } finally {
    loopback.close()
  }
}
