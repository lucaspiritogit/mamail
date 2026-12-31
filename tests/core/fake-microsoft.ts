import { createHash } from 'node:crypto'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export const CLIENT_ID = '11111111-2222-3333-4444-555555555555'
export const TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad'

/** Sends the redirect that a browser would follow at the end of a sign-in. */
export function redirect(authorizeUrl: string, params: Record<string, string>, init?: RequestInit): Promise<Response> {
  const url = new URL(authorizeUrl)
  const target = new URL(url.searchParams.get('redirect_uri')!)
  target.search = new URLSearchParams({ state: url.searchParams.get('state')!, ...params }).toString()
  return fetch(target, init)
}

/** A token endpoint on a local socket that checks requests like Microsoft does. */
export class FakeMicrosoft {
  /** Every token request, in order. */
  readonly requests: URLSearchParams[] = []
  /** Authorize URLs that were opened in the "browser". */
  readonly opened: URL[] = []
  /** Access tokens the mail server accepts. Shared with FakeImap. */
  readonly accessTokens = new Set<string>()
  /** What the user does in the browser. Finishes the sign-in by default. */
  browser: (url: string) => unknown = (url) => redirect(url, { code: 'the-code' })
  claims: Record<string, unknown> = { preferred_username: 'me@outlook.com', oid: 'user-1' }
  expiresIn = 3600
  /** What the user has allowed. A refresh for anything else fails, like it does at Microsoft. */
  scope = 'https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send'
  /** Access tokens for sending. Shared with FakeSmtp. */
  readonly smtpTokens = new Set<string>()
  /** Answers instead of the normal token response. */
  override: ((form: URLSearchParams, response: ServerResponse) => void) | null = null
  /** Holds back answers to refresh requests until it resolves. */
  hold: Promise<void> | null = null
  refreshToken = ''
  private count = 0
  private readonly server: Server
  private url = ''

  constructor() {
    this.server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => void this.answer(new URLSearchParams(body), response))
    })
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async close(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise((resolve) => this.server.close(resolve))
  }

  get endpoints(): { authorize: string; token: string } {
    return { authorize: `${this.url}/authorize`, token: `${this.url}/token` }
  }

  openBrowser = async (url: string): Promise<void> => {
    this.opened.push(new URL(url))
    // Like a real browser: the app does not get to wait for it.
    void Promise.resolve(this.browser(url)).catch(() => {})
  }

  static fail(status: number, error: string, code?: number) {
    return (_form: URLSearchParams, response: ServerResponse): void => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(
        JSON.stringify({ error, error_description: code ? `AADSTS${code}: raw text` : 'raw text', error_codes: code ? [code] : [] })
      )
    }
  }

  refreshes(): number {
    return this.requests.filter((form) => form.get('grant_type') === 'refresh_token').length
  }

  private async answer(form: URLSearchParams, response: ServerResponse): Promise<void> {
    this.requests.push(form)
    const refresh = form.get('grant_type') === 'refresh_token'
    if (refresh && this.hold) await this.hold
    if (this.override) return this.override(form, response)
    const last = this.opened.at(-1)?.searchParams
    const valid = refresh
      ? form.get('refresh_token') === this.refreshToken
      : form.get('code') === 'the-code' &&
        form.get('redirect_uri') === last?.get('redirect_uri') &&
        createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === last?.get('code_challenge')
    if (!valid || form.get('client_id') !== CLIENT_ID || form.has('client_secret')) {
      return FakeMicrosoft.fail(400, 'invalid_grant', 70000)(form, response)
    }
    const wanted = (form.get('scope') ?? '').split(' ').filter((scope) => scope.startsWith('https://'))
    if (refresh && !wanted.every((scope) => this.scope.includes(scope))) {
      return FakeMicrosoft.fail(400, 'invalid_grant', 65001)(form, response)
    }
    const granted = refresh ? wanted.join(' ') : this.scope
    this.count++
    this.refreshToken = `refresh-token-${this.count}`
    const accessToken = `access-token-${this.count}`
    if (!granted.includes('https://') || granted.includes('IMAP.')) this.accessTokens.add(accessToken)
    if (granted.includes('SMTP.')) this.smtpTokens.add(accessToken)
    const claims = {
      aud: CLIENT_ID,
      iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
      tid: TENANT,
      sub: 'pairwise',
      exp: Math.floor(Date.now() / 1000) + 3600,
      nonce: last?.get('nonce'),
      ...this.claims
    }
    const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        token_type: 'Bearer',
        access_token: accessToken,
        refresh_token: this.refreshToken,
        expires_in: this.expiresIn,
        scope: granted,
        id_token: `${encode({ alg: 'RS256' })}.${encode(claims)}.signature`
      })
    )
  }
}
