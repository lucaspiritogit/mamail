import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MICROSOFT_ENDPOINTS, type DeviceCode, type MicrosoftConfig } from '../../src/core/oauth/config'
import { SignInCancelled } from '../../src/core/oauth/errors'
import { authorize, type SignedIn } from '../../src/core/oauth/microsoft'
import { CLIENT_ID, TENANT } from '../core/fake-microsoft'

type Body = Record<string, unknown>
type Reply = { status?: number; body: Body } | 'drop'

const START: Body = {
  device_code: 'device-secret', user_code: 'ABCD1234', verification_uri: 'https://microsoft.com/devicelogin',
  expires_in: 900, interval: 0.01
}

const fail = (error: string, code?: number): Reply => ({
  status: 400, body: { error, error_description: 'raw text', error_codes: code ? [code] : [] }
})

const idToken = (claims: Body = {}): string => {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  const all = {
    aud: CLIENT_ID, iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, tid: TENANT, oid: 'user-1',
    exp: Math.floor(Date.now() / 1000) + 3600, preferred_username: 'me@outlook.com', ...claims
  }
  return `${encode({ alg: 'RS256' })}.${encode(all)}.signature`
}

const success = (claims?: Body, change: Body = {}): Reply => ({
  body: {
    access_token: 'access', refresh_token: 'refresh', expires_in: 3600, id_token: idToken(claims),
    scope: 'https://outlook.office.com/IMAP.AccessAsUser.All', ...change
  }
})

let server: Server
let requests: { path: string; form: URLSearchParams }[]
let start: Reply
/** One answer per poll; the last one repeats. */
let polls: Reply[]
let config: MicrosoftConfig
const shown = vi.fn<(code: DeviceCode) => void>()

const run = (signal = new AbortController().signal): Promise<SignedIn> =>
  authorize(config, { loginHint: 'me@outlook.com', chooseAccount: false }, signal)

beforeEach(async () => {
  requests = []
  shown.mockClear()
  start = { body: START }
  polls = [success()]
  server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      requests.push({ path: request.url!, form: new URLSearchParams(body) })
      const reply = request.url === '/devicecode' ? start : polls.length > 1 ? polls.shift()! : polls[0]!
      if (reply === 'drop') return void response.destroy()
      response.writeHead(reply.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  config = {
    clientId: CLIENT_ID, openBrowser: vi.fn(), onDeviceCode: shown, timeoutMs: 1000,
    endpoints: { ...MICROSOFT_ENDPOINTS, authorize: `${url}/authorize`, token: `${url}/token`, deviceCode: `${url}/devicecode` }
  }
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

it('shows the code, waits for the user, and never opens a browser', async () => {
  polls = [fail('authorization_pending'), 'drop', { status: 503, body: {} }, fail('authorization_pending'), success()]
  const { identity, tokens } = await run()
  expect(identity).toEqual({ id: `${TENANT}:user-1`, name: 'me@outlook.com', addresses: ['me@outlook.com'] })
  expect(tokens).toMatchObject({ accessToken: 'access', refreshToken: 'refresh' })
  // The device code would let others finish the sign-in, so it is not part of what is shown.
  expect(shown.mock.calls).toEqual([[{ userCode: 'ABCD1234', verificationUrl: 'https://microsoft.com/devicelogin' }]])
  expect(config.openBrowser).not.toHaveBeenCalled()
  expect(requests.map(({ path }) => path)).toEqual(['/devicecode', ...Array<string>(5).fill('/token')])
  expect(requests[0]!.form.get('scope')).toContain('IMAP.AccessAsUser.All')
  expect(Object.fromEntries(requests[1]!.form)).toMatchObject({
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: 'device-secret', client_id: CLIENT_ID
  })
})

it.each<[string, Reply, RegExp]>([
  ['declined', fail('authorization_declined'), /did not get your permission/],
  ['too late', fail('expired_token'), /not finished in time/],
  ['blocked by the organization', fail('access_denied', 53003), /security rules/],
  ['no public client', fail('invalid_client', 7000218), /Allow public client flows/],
  ['unknown code', fail('bad_verification_code'), /could not complete the sign-in/],
  ['the wrong audience', success({ aud: 'other' }), /does not belong/],
  ['the wrong issuer', success({ iss: 'https://evil.test' }), /does not belong/],
  ['no user', success({ oid: undefined }), /does not belong/],
  ['an old token', success({ exp: 1 }), /out of date/],
  ['no permission for mail', success({}, { scope: 'openid' }), /permission to read this mailbox/],
  ['no refresh token', success({}, { refresh_token: undefined }), /permission to read this mailbox/]
])('stops when the answer is: %s', async (_name, reply, message) => {
  polls = [reply]
  const error = await run().catch((reason: Error) => reason)
  expect((error as Error).message).toMatch(message)
  expect((error as Error).message).not.toMatch(/raw text/)
  expect(requests).toHaveLength(2)
})

it('explains a registration without public client flows before showing anything', async () => {
  start = fail('invalid_client', 7000218)
  await expect(run()).rejects.toThrow(/Allow public client flows/)
  expect(shown).not.toHaveBeenCalled()
})

it.each(['http://microsoft.com/devicelogin', 'javascript:alert(1)', 'nothing'])('does not show the link %s', async (link) => {
  start = { body: { ...START, verification_uri: link } }
  await expect(run()).rejects.toThrow(/incomplete answer/)
  expect(shown).not.toHaveBeenCalled()
})

it('ends when the code expires', async () => {
  polls = [fail('authorization_pending')]
  start = { body: { ...START, expires_in: 0.1 } }
  await expect(run()).rejects.toThrow(/not finished in time/)
})

it('ends at once when it is cancelled', async () => {
  start = { body: { ...START, interval: 60 } }
  const abort = new AbortController()
  const waiting = run(abort.signal)
  await vi.waitFor(() => expect(shown).toHaveBeenCalled())
  abort.abort()
  await expect(waiting).rejects.toBeInstanceOf(SignInCancelled)
  expect(requests).toHaveLength(1)
})
