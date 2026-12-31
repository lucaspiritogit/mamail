import { request } from 'node:http'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MicrosoftSignInInput, MicrosoftSignInResult } from '@shared/types'
import { Credentials } from '../../src/core/credentials'
import type { MailEngine } from '../../src/core/engine'
import { AccessTokens } from '../../src/core/oauth/access-tokens'
import { MICROSOFT_ENDPOINTS, microsoftClientId } from '../../src/core/oauth/config'
import { describeOAuthError } from '../../src/core/oauth/errors'
import { FakeImap, READ_ONLY_COMMANDS } from './fake-imap'
import { CLIENT_ID, FakeMicrosoft, redirect } from './fake-microsoft'
import { account, createEngine, fakeSecretBox, list, resync, statusOf, subjects, tempDir, until, untilIdle } from './helpers'

let dir: ReturnType<typeof tempDir>
let file: string
let imap: FakeImap
let port: number
let microsoft: FakeMicrosoft
const engines: MailEngine[] = []

const start = (options: Parameters<typeof createEngine>[1] = {}): ReturnType<typeof createEngine> => {
  const created = createEngine(file, {
    ...options,
    microsoft: {
      clientId: CLIENT_ID,
      openBrowser: microsoft.openBrowser,
      endpoints: { ...MICROSOFT_ENDPOINTS, ...microsoft.endpoints, imap: { host: '127.0.0.1', port, secure: false } },
      ...options.microsoft
    }
  })
  engines.push(created.engine)
  return created
}

const input = (change: Partial<MicrosoftSignInInput> = {}): MicrosoftSignInInput => ({
  email: 'me@outlook.com', label: '', chooseAccount: false, ...change
})

const added = (result: MicrosoftSignInResult): number => {
  if (result.status !== 'done') throw new Error(`Not added: ${result.status}`)
  return result.account.id
}

const errorOf = (engine: MailEngine, id: number): string | null =>
  engine.listAccounts().find((entry) => entry.id === id)!.lastError

/** The secrets as stored, decrypted with the test key. */
const storedSecrets = (): string[] => {
  const db = new Database(file, { readonly: true })
  const rows = db.prepare('SELECT secret FROM credentials ORDER BY account_id').pluck().all() as Buffer[]
  db.close()
  return rows.map((row) => Buffer.from(row.map((byte) => byte ^ 0x5a)).toString())
}

/** Ends the current connection, so that the next one has to log in again. */
const reconnect = async (engine: MailEngine, id: number, condition: () => boolean, what: string): Promise<void> => {
  imap.dropConnections()
  await until(() => {
    if (condition()) return true
    engine.syncNow(id)
    return false
  }, what)
}

beforeEach(async () => {
  dir = tempDir()
  file = join(dir.path, 'mail.db')
  imap = new FakeImap()
  port = await imap.listen()
  microsoft = new FakeMicrosoft()
  await microsoft.listen()
  imap.accessTokens = microsoft.accessTokens
})

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.stop()))
  await imap.close()
  await microsoft.close()
  dir.remove()
})

describe('signing in', () => {
  it('uses the code flow with PKCE, adds the account and syncs it like Exchange needs it', async () => {
    imap.addMailbox('Sent Items')
    imap.addMailbox('Junk Email')
    imap.addMailbox('Deleted Items')
    for (let i = 0; i < 3; i++) imap.add('INBOX')
    const { engine } = start()
    const result = await engine.signInWithMicrosoft(input())
    const id = added(result)

    const query = Object.fromEntries(microsoft.opened[0]!.searchParams)
    expect(query).toMatchObject({
      client_id: CLIENT_ID,
      response_type: 'code',
      code_challenge_method: 'S256',
      login_hint: 'me@outlook.com',
      redirect_uri: expect.stringMatching(/^http:\/\/localhost:\d+$/)
    })
    expect(query.scope!.split(' ').sort()).toEqual([
      'email', 'https://outlook.office.com/IMAP.AccessAsUser.All', 'https://outlook.office.com/SMTP.Send',
      'offline_access', 'openid', 'profile'
    ])
    expect(new Set([query.state, query.nonce, query.code_challenge]).size).toBe(3)
    expect(query.state!.length).toBeGreaterThanOrEqual(43)

    await untilIdle(engine, id)
    expect(engine.listAccounts()[0]).toMatchObject({ email: 'me@outlook.com', provider: 'outlook', signIn: 'microsoft' })
    expect(engine.listFolders().map((folder) => folder.role)).toEqual(['inbox', 'sent', 'junk', 'trash'])

    // Flags, deletions and new mail, without CONDSTORE or QRESYNC.
    imap.setFlags('INBOX', 2, ['\\Seen', '\\Flagged'])
    imap.expunge('INBOX', 1)
    imap.add('INBOX', { subject: 'Newest' })
    await resync(engine, id)
    expect(subjects(engine)).toEqual(['Newest', 'Message 3', 'Message 2'])
    expect(subjects(engine, { kind: 'unified', filter: 'flagged' })).toEqual(['Message 2'])
    expect((await engine.getMessage(list(engine)[0]!.id)).text).toContain('Hello number 4')

    const names = imap.commands.map((command) => /^(UID \w+|\w+)/.exec(command)![0])
    expect(names.filter((name) => !READ_ONLY_COMMANDS.has(name) || name === 'LOGIN')).toEqual([])
    expect(microsoft.refreshes()).toBe(0)
  })

  it('uses http://localhost:<port> without a path or slash, the same in both requests, and is called back on /', async () => {
    let status = 0
    microsoft.browser = async (href) => {
      const url = new URL(href)
      const query = new URLSearchParams({ code: 'the-code', state: url.searchParams.get('state')! })
      status = (await fetch(`${url.searchParams.get('redirect_uri')}/?${query}`)).status
    }
    const { engine } = start()
    added(await engine.signInWithMicrosoft(input()))
    expect(status).toBe(200)
    // The raw text, because URL objects would add the slash that must not be there.
    expect(microsoft.opened[0]!.search).toMatch(/[?&]redirect_uri=http%3A%2F%2Flocalhost%3A\d+(&|$)/)
    expect(microsoft.requests[0]!.get('redirect_uri')).toMatch(/^http:\/\/localhost:\d+$/)
    expect(microsoft.requests[0]!.get('redirect_uri')).toBe(microsoft.opened[0]!.searchParams.get('redirect_uri'))
  })

  it('stores only the encrypted refresh token and shows no token to the window or the log', async () => {
    const log = (['log', 'info', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}))
    const { engine, events } = start()
    const result = await engine.signInWithMicrosoft(input())
    await untilIdle(engine, added(result))
    const visible = JSON.stringify([result, events, engine.listAccounts(), engine.listFolders(), log.map((spy) => spy.mock.calls)])
    log.forEach((spy) => spy.mockRestore())
    expect(visible).not.toMatch(/token-\d|the-code|user-1/)
    expect(storedSecrets()).toEqual(['refresh-token-1'])
    const db = new Database(file, { readonly: true })
    const rows = JSON.stringify([
      db.prepare('SELECT * FROM accounts').all(),
      (db.prepare('SELECT secret FROM credentials').pluck().get() as Buffer).toString('latin1')
    ])
    db.close()
    expect(rows).not.toMatch(/token-\d/)
  })

  it('answers on both loopback addresses with a fixed page, and refuses everything else', async () => {
    let finished!: () => void
    const checks = new Promise<void>((resolve) => (finished = resolve))
    const statuses: Record<string, number> = {}
    let page = ''
    microsoft.browser = async (href) => {
      const url = new URL(href)
      const target = new URL(url.searchParams.get('redirect_uri')!)
      const state = url.searchParams.get('state')!
      const send = (host: string, path: string, method = 'GET', name = target.host): Promise<[number, string]> =>
        new Promise((resolve, reject) => {
          const sent = request({ host, port: target.port, path, method, headers: { host: name } }, (response) => {
            let body = ''
            response.on('data', (chunk) => (body += chunk))
            response.on('end', () => resolve([response.statusCode!, body]))
          })
          sent.on('error', reject)
          sent.end()
        })
      statuses.path = (await send('127.0.0.1', `/other?code=x&state=${state}`))[0]
      statuses.method = (await send('127.0.0.1', `/?code=x&state=${state}`, 'POST'))[0]
      statuses.host = (await send('127.0.0.1', `/?code=x&state=${state}`, 'GET', 'evil.test'))[0]
      const wrong = await send('127.0.0.1', '/?code=x&state=<script>evil</script>')
      statuses.state = wrong[0]
      expect(wrong[1]).not.toContain('evil')
      const done = await send('::1', `/?code=the-code&state=${state}&extra=<b>reflected</b>`).catch(() =>
        send('127.0.0.1', `/?code=the-code&state=${state}&extra=<b>reflected</b>`)
      )
      statuses.done = done[0]
      page = done[1]
      statuses.again = await send('127.0.0.1', `/?code=the-code&state=${state}`).then(([status]) => status, () => 0)
      finished()
    }
    const { engine } = start()
    added(await engine.signInWithMicrosoft(input()))
    await checks
    expect(statuses).toEqual({ path: 404, method: 405, host: 400, state: 400, done: 200, again: 0 })
    expect(page).toContain('You can close this window')
    expect(page).not.toContain('reflected')
  })

  it('never accepts an answer with the wrong state, and stops after the time limit', async () => {
    let status = 0
    microsoft.browser = async (url) => (status = (await redirect(url, { state: 'wrong', code: 'the-code' })).status)
    const { engine } = start({ microsoft: { timeoutMs: 200 } })
    await expect(engine.signInWithMicrosoft(input())).rejects.toThrow(/not finished in time/)
    expect(status).toBe(400)
    expect(microsoft.requests).toEqual([])
    expect(engine.listAccounts()).toEqual([])
    await expect(fetch(microsoft.opened[0]!.searchParams.get('redirect_uri')!)).rejects.toThrow()
  })

  it.each([
    ['nonce', { nonce: 'other' }, /does not belong to this sign-in/],
    ['audience', { aud: 'other' }, /does not belong to this sign-in/],
    ['issuer', { iss: 'https://evil.test/v2.0' }, /does not belong to this sign-in/],
    ['expiry', { exp: Math.floor(Date.now() / 1000) - 3600 }, /clock/]
  ])('refuses an ID token with the wrong %s', async (_name, claims, message) => {
    microsoft.claims = { ...microsoft.claims, ...claims }
    const { engine } = start()
    await expect(engine.signInWithMicrosoft(input())).rejects.toThrow(message)
    expect(engine.listAccounts()).toEqual([])
    expect(imap.logins).toEqual([])
  })

  it('can be cancelled, and closes its port', async () => {
    microsoft.browser = () => {}
    const { engine } = start()
    const result = engine.signInWithMicrosoft(input())
    await until(() => microsoft.opened.length === 1)
    engine.cancelMicrosoftSignIn()
    expect(await result).toEqual({ status: 'cancelled' })
    await expect(fetch(microsoft.opened[0]!.searchParams.get('redirect_uri')!)).rejects.toThrow()
  })

  it('has one sign-in at a time: a second one ends the first', async () => {
    microsoft.browser = () => {}
    const { engine } = start()
    const first = engine.signInWithMicrosoft(input())
    await until(() => microsoft.opened.length === 1)
    microsoft.browser = (url) => redirect(url, { code: 'the-code' })
    const second = engine.signInWithMicrosoft(input())
    expect(await first).toEqual({ status: 'cancelled' })
    added(await second)
    expect(engine.listAccounts()).toHaveLength(1)
  })

  it.each([
    ['declined', { error: 'access_denied', error_description: 'AADSTS65004: raw text' }, /did not get your permission/],
    ['cancelled at Microsoft', { error: 'access_denied', error_description: 'the user canceled' }, /did not get your permission/],
    ['admin approval', { error: 'access_denied', error_description: 'AADSTS90094: raw text' }, /Ask your IT administrator/],
    ['missing consent', { error: 'consent_required', error_description: 'AADSTS65001: raw text' }, /Ask your IT administrator/]
  ])('explains: %s', async (_name, answer, message) => {
    microsoft.browser = (url) => redirect(url, answer)
    const { engine } = start()
    const error = await engine.signInWithMicrosoft(input()).catch((reason: Error) => reason)
    expect((error as Error).message).toMatch(message)
    expect((error as Error).message).not.toMatch(/raw|AADSTS/)
    expect(microsoft.requests).toEqual([])
  })

  it('explains admin approval when the token endpoint asks for it', () => {
    expect(describeOAuthError({ error: 'invalid_grant', codes: [65001] })).toMatchObject({
      kind: 'auth', message: expect.stringContaining('IT administrator')
    })
  })

  it('explains that IMAP may be off, and saves nothing', async () => {
    imap.accessTokens = new Set()
    const { engine } = start()
    await expect(engine.signInWithMicrosoft(input())).rejects.toThrow(/Forwarding and IMAP.*Let devices and apps use IMAP/)
    imap.accessTokens = microsoft.accessTokens
    imap.refuse = 'EXAMINE'
    await expect(engine.signInWithMicrosoft(input())).rejects.toThrow(/IMAP is probably turned off/)
    expect(engine.listAccounts()).toEqual([])
    expect(storedSecrets()).toEqual([])
  })

  it('refuses a sign-in without the mail permission', async () => {
    microsoft.scope = 'openid profile'
    await expect(start().engine.signInWithMicrosoft(input())).rejects.toThrow(/permission to read this mailbox/)
  })

  it('opens no browser without a client ID, and says so', async () => {
    const { engine } = start({ microsoft: { clientId: '' } })
    expect(await engine.discoverSettings('me@outlook.com')).toMatchObject({
      signIn: 'microsoft', supported: false, hint: expect.stringContaining('not set up')
    })
    await expect(engine.signInWithMicrosoft(input())).rejects.toThrow(/not set up/)
    expect(microsoft.opened).toEqual([])
  })

  it('opens no browser when the result could not be stored', async () => {
    const { engine } = start({ secretBox: fakeSecretBox(false) })
    await expect(engine.signInWithMicrosoft(input())).rejects.toThrow(/secure password storage/)
    expect(microsoft.opened).toEqual([])
  })
})

describe('another address than the one typed', () => {
  it('asks first, then adds the mailbox Microsoft reported', async () => {
    const { engine } = start()
    const result = await engine.signInWithMicrosoft(input({ email: 'alias@outlook.com' }))
    expect(result).toEqual({ status: 'different-address', signedInAs: 'me@outlook.com', mailbox: 'me@outlook.com' })
    expect(engine.listAccounts()).toEqual([])
    expect(imap.logins).toEqual([])
    added(await engine.confirmMicrosoftSignIn())
    expect(engine.listAccounts()[0]).toMatchObject({ email: 'me@outlook.com', label: 'me@outlook.com' })
    await expect(engine.confirmMicrosoftSignIn()).rejects.toThrow(/no longer open/)
  })

  it('forgets the sign-in when the user says no', async () => {
    const { engine } = start()
    await engine.signInWithMicrosoft(input({ email: 'alias@outlook.com' }))
    engine.cancelMicrosoftSignIn()
    await expect(engine.confirmMicrosoftSignIn()).rejects.toThrow(/no longer open/)
    expect(engine.listAccounts()).toEqual([])
  })

  it('keeps the typed address when the sign-in name belongs to another provider', async () => {
    microsoft.claims = { preferred_username: 'me@gmail.com', email: 'me@gmail.com', oid: 'user-1' }
    imap.usernames = ['me@outlook.com']
    const { engine } = start()
    expect(await engine.signInWithMicrosoft(input())).toEqual({
      status: 'different-address', signedInAs: 'me@gmail.com', mailbox: 'me@outlook.com'
    })
    const id = added(await engine.confirmMicrosoftSignIn())
    expect(engine.listAccounts()[0]!.email).toBe('me@outlook.com')
    expect(imap.logins.slice(0, 2)).toEqual([
      { username: 'me@gmail.com', accepted: false },
      { username: 'me@outlook.com', accepted: true }
    ])
    await untilIdle(engine, id)
  })

  it('recognizes the contact address of a work account with a different sign-in name', async () => {
    microsoft.claims = { preferred_username: 'me@acme.onmicrosoft.com', email: 'Me@Acme.com', oid: 'user-1' }
    const { engine } = start()
    added(await engine.signInWithMicrosoft(input({ email: 'me@acme.com', label: 'Work' })))
    expect(engine.listAccounts()[0]).toMatchObject({ email: 'me@acme.com', label: 'Work' })
    expect(imap.logins[0]).toEqual({ username: 'me@acme.onmicrosoft.com', accepted: true })
  })

  it('does not add the same mailbox twice under two addresses', async () => {
    const { engine } = start()
    added(await engine.signInWithMicrosoft(input()))
    microsoft.claims = { preferred_username: 'renamed@outlook.com', oid: 'user-1' }
    await expect(engine.signInWithMicrosoft(input({ email: 'renamed@outlook.com' }))).rejects.toThrow(
      /already been added as me@outlook\.com/
    )
  })
})

describe('tokens', () => {
  it('closes a connection before its token expires and opens the next one with a fresh token', async () => {
    microsoft.expiresIn = 4
    const { engine } = start({ config: { pollIntervalMs: 100, retryBaseMs: 60_000 } })
    const id = added(await engine.signInWithMicrosoft(input()))
    const seen = new Set<string>()
    await until(() => {
      seen.add(statusOf(engine, id))
      return microsoft.refreshes() > 0 && storedSecrets()[0] === microsoft.refreshToken
    }, 'the renewal')
    expect(imap.logins.every((login) => login.accepted)).toBe(true)
    expect([...seen].filter((status) => status.includes('error'))).toEqual([])
  }, 10_000)

  it('gets a token after a restart and saves the rotated one', async () => {
    const first = start().engine
    const id = added(await first.signInWithMicrosoft(input()))
    await untilIdle(first, id)
    await engines.splice(0)[0]!.stop()

    const before = storedSecrets()[0]
    const second = start().engine
    second.start()
    await untilIdle(second, id)
    await until(() => storedSecrets()[0] !== before, 'the rotated token')
    expect(storedSecrets()).toEqual([microsoft.refreshToken])
    expect(microsoft.requests.at(-1)!.get('refresh_token')).toBe(before)
  })

  const tokens = (load = async () => 'refresh-token-0') => {
    const saved: string[] = []
    const credentials = { load, encrypt: async (value: string) => Buffer.from(value), save: (_id: number, value: Buffer) => void saved.push(value.toString()) }
    microsoft.refreshToken = 'refresh-token-0'
    const config = {
      clientId: CLIENT_ID,
      openBrowser: microsoft.openBrowser,
      endpoints: { ...MICROSOFT_ENDPOINTS, ...microsoft.endpoints },
      timeoutMs: 1000
    }
    return { saved, credentials, cache: new AccessTokens(config, credentials as unknown as Credentials) }
  }

  it('shares one refresh between callers, per account', async () => {
    const { cache, saved } = tokens()
    const results = await Promise.all([cache.get(1), cache.get(1), cache.get(1)])
    expect(new Set(results.map((entry) => entry.accessToken))).toEqual(new Set(['access-token-1']))
    await cache.get(1)
    expect(microsoft.refreshes()).toBe(1)
    expect(saved).toEqual(['refresh-token-1'])
  })

  it('refreshes before the token expires, not after', async () => {
    const { cache } = tokens()
    cache.replace(1, { accessToken: 'old', refreshToken: null, expiresAt: Date.now() + 3_600_000 })
    expect((await cache.get(1)).accessToken).toBe('old')
    vi.useFakeTimers({ now: Date.now() + 3_600_000 - 9 * 60_000, toFake: ['Date'] })
    try {
      expect((await cache.get(1)).accessToken).toBe('access-token-1')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a rotated token in memory when it cannot be saved, and tries again', async () => {
    const { cache, credentials, saved } = tokens()
    const { save } = credentials
    credentials.save = () => {
      throw new Error('disk full')
    }
    const { accessToken } = await cache.get(1)
    expect(accessToken).toBe('access-token-1')
    credentials.save = save
    cache.reject(1, accessToken)
    await cache.get(1)
    expect(microsoft.requests.at(-1)!.get('refresh_token')).toBe('refresh-token-1')
    expect(saved).toEqual(['refresh-token-2'])
  })

  it('does not let a slow refresh overwrite a newer sign-in', async () => {
    let release!: () => void
    microsoft.hold = new Promise((resolve) => (release = resolve))
    const { cache, saved } = tokens()
    const slow = cache.get(1).catch(() => 'stopped')
    await until(() => microsoft.requests.length === 1)
    cache.replace(1, { accessToken: 'new', refreshToken: 'new-refresh', expiresAt: Date.now() + 3_600_000 })
    release()
    expect(await slow).toBe('stopped')
    expect((await cache.get(1)).accessToken).toBe('new')
    expect(saved).toEqual([])
  })

  it('does not let a re-encrypted old secret overwrite a new one', async () => {
    let stored = Buffer.from('old')
    const credentials = new Credentials(
      {
        isAvailable: async () => true,
        encrypt: async (plain) => {
          stored = Buffer.from('new')
          return Buffer.from(plain)
        },
        decrypt: async (data) => ({ value: data.toString(), shouldReEncrypt: true })
      },
      { getSecret: () => stored, saveSecret: (_id, secret) => void (stored = secret as typeof stored) }
    )
    expect(await credentials.load(1)).toBe('old')
    expect(stored.toString()).toBe('new')
  })

  it.each(['invalid_grant', 'interaction_required'])('asks to sign in again after %s, and keeps the mail', async (error) => {
    imap.add('INBOX')
    const { engine } = start()
    const id = added(await engine.signInWithMicrosoft(input()))
    await untilIdle(engine, id)

    microsoft.accessTokens.clear()
    microsoft.override = FakeMicrosoft.fail(400, error, 50173)
    await reconnect(engine, id, () => statusOf(engine, id) === 'auth-error', 'the auth error')
    expect(errorOf(engine, id)).toMatch(/sign in again/)
    expect(subjects(engine)).toEqual(['Message 1'])

    microsoft.override = null
    imap.add('INBOX', { subject: 'After signing in' })
    const messageId = list(engine)[0]!.id
    expect(await engine.signInAgain({ accountId: id, chooseAccount: false })).toMatchObject({ status: 'done', account: { id } })
    await until(() => subjects(engine).includes('After signing in'), 'new mail')
    expect(list(engine).map((message) => message.id)).toContain(messageId)
    expect(storedSecrets()).toEqual([microsoft.refreshToken])
  })

  it.each<[string, FakeMicrosoft['override']]>([
    ['a dropped connection', (_form, response) => response.destroy()],
    ['a server error', FakeMicrosoft.fail(503, 'invalid_grant')],
    ['a Wi-Fi login page', (_form, response) => response.writeHead(200).end('<html>Log in to the Wi-Fi</html>')]
  ])('does not mistake %s for a failed sign-in, and recovers', async (_name, failure) => {
    const { engine } = start({ config: { retryBaseMs: 10, retryMaxMs: 20 } })
    const id = added(await engine.signInWithMicrosoft(input()))
    await untilIdle(engine, id)
    microsoft.accessTokens.clear()
    microsoft.override = failure
    const seen = new Set<string>()
    await reconnect(engine, id, () => {
      seen.add(statusOf(engine, id))
      return microsoft.refreshes() >= 3 && seen.has('error')
    }, 'retries')
    expect(seen).not.toContain('auth-error')
    microsoft.override = null
    imap.add('INBOX', { subject: 'Back again' })
    await until(() => subjects(engine).includes('Back again'), 'recovery')
  })

  it('renews at once when the mail server refuses a token from the cache', async () => {
    const { engine } = start()
    const id = added(await engine.signInWithMicrosoft(input()))
    await untilIdle(engine, id)
    microsoft.accessTokens.clear()
    imap.add('INBOX', { subject: 'With a new token' })
    await reconnect(engine, id, () => subjects(engine).includes('With a new token'), 'the new token')
    expect(microsoft.refreshes()).toBeGreaterThanOrEqual(1)
  })
})

describe('signing in again', () => {
  it('refuses another Microsoft account and changes nothing', async () => {
    const { engine } = start()
    const id = added(await engine.signInWithMicrosoft(input()))
    const [secret] = storedSecrets()
    microsoft.claims = { preferred_username: 'other@outlook.com', oid: 'user-2' }
    expect(await engine.signInAgain({ accountId: id, chooseAccount: true })).toEqual({
      status: 'wrong-account', signedInAs: 'other@outlook.com'
    })
    expect(storedSecrets()).toEqual([secret])
    const query = microsoft.opened.at(-1)!.searchParams
    expect([query.get('prompt'), query.get('login_hint')]).toEqual(['select_account', null])
  })

  it('accepts the same account after it was renamed', async () => {
    const { engine } = start()
    const id = added(await engine.signInWithMicrosoft(input()))
    microsoft.claims = { preferred_username: 'renamed@outlook.com', oid: 'user-1' }
    imap.usernames = ['renamed@outlook.com']
    expect(await engine.signInAgain({ accountId: id, chooseAccount: false })).toMatchObject({ status: 'done' })
    expect(imap.logins.at(-1)).toEqual({ username: 'renamed@outlook.com', accepted: true })
    expect(engine.listAccounts()).toHaveLength(1)
  })

  it('is not for password accounts', async () => {
    imap.accessTokens = null
    const { engine } = start()
    const { id } = await engine.addAccount(account(port))
    await expect(engine.signInAgain({ accountId: id, chooseAccount: false })).rejects.toThrow(/does not use Microsoft/)
    expect(microsoft.opened).toEqual([])
  })
})

describe('configuration', () => {
  it('takes only the client ID from the environment', () => {
    expect(microsoftClientId({ MAMAIL_MS_CLIENT_ID: ` ${CLIENT_ID} ` })).toBe(CLIENT_ID)
    expect(microsoftClientId({ MAMAIL_MS_CLIENT_ID: 'https://evil.test' })).toBe('')
    // Not set up: neither a built-in ID nor one from the environment.
    expect(microsoftClientId({}, '')).toBe('')
    expect(microsoftClientId({}, CLIENT_ID)).toBe(CLIENT_ID)
    expect(MICROSOFT_ENDPOINTS).toEqual({
      authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      deviceCode: 'https://login.microsoftonline.com/common/oauth2/v2.0/devicecode',
      imap: { host: 'outlook.office365.com', port: 993, secure: true },
      smtpPersonal: { host: 'smtp-mail.outlook.com', port: 587, secure: false },
      smtpWork: { host: 'smtp.office365.com', port: 587, secure: false }
    })
  })
})
