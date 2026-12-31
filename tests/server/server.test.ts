import { readdirSync, readFileSync } from 'node:fs'
import { get as httpGet, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { API_METHODS } from '@shared/types'
import { createSecretBox } from '../../src/server/secret-box'
import { until } from '../core/helpers'
import { ask, PASSWORD, testServer, type TestServer } from './helpers'

const JSON_TYPE = { 'content-type': 'application/json' }

describe('a server that is set up', () => {
  let test: TestServer
  let origin: string
  beforeAll(async () => {
    test = await testServer()
    origin = `http://127.0.0.1:${test.server.port}`
    await test.setUp()
  })
  afterAll(() => test.stop())

  it('answers the API only with a session', async () => {
    expect((await test.post('/api/listAccounts')).json).toEqual({ ok: true, value: [] })
    for (const cookie of ['', 'mamail=', 'mamail=wrong', `mamail=${'x'.repeat(5000)}`]) {
      for (const method of API_METHODS) expect((await test.post(`/api/${method}`, {}, { cookie })).status).toBe(401)
      expect((await test.get('/api/events', { cookie })).status).toBe(401)
      expect((await test.get('/api/session', { cookie })).json).toEqual({ state: 'login' })
    }
    expect((await test.get('/api/session')).json).toEqual({ state: 'ready' })
  })

  it('does not know other methods', async () => {
    for (const name of ['nothing', 'constructor', '__proto__', 'onEvent']) {
      expect((await test.post(`/api/${name}`)).status).toBe(404)
    }
    expect((await test.get('/api/listAccounts')).status).toBe(404)
  })

  it('passes on the argument, and explains what is wrong with it', async () => {
    expect((await test.post('/api/getMessage', { argument: 'x' })).json).toEqual({ ok: false, error: 'Invalid id.' })
    expect((await test.post('/api/openExternal', { argument: 'https://example.org' })).json).toEqual({
      ok: false, error: expect.stringContaining('cannot open links')
    })
  })

  it('takes large requests for attachments only, and only after the login and origin checks', async () => {
    const data = 'A'.repeat(24 * 1024 * 1024)
    const argument = { draftId: 999, filename: 'a', mimeType: '', data }
    const body = JSON.stringify({ argument })
    // It got as far as the drafts, so all of it was accepted.
    expect((await test.post('/api/addDraftAttachment', body)).json).toEqual({ ok: false, error: 'This draft no longer exists.' })
    // Only announced: the server answers without reading it.
    const announce = async (path: string, size: number, headers = {}): Promise<number> =>
      (await test.post(path, '', { 'content-length': String(size), ...headers })).status
    expect(await announce('/api/addDraftAttachment', 25 * 1024 * 1024)).toBe(413)
    expect(await announce('/api/addDraftAttachment', body.length, { cookie: '' })).toBe(401)
    expect(await announce('/api/addDraftAttachment', body.length, { origin: 'https://evil.test' })).toBe(403)
    for (const method of API_METHODS.filter((name) => name !== 'addDraftAttachment')) {
      expect(await announce(`/api/${method}`, 257 * 1024), method).toBe(413)
    }
  })

  it('saves the longest text that a draft can have', async () => {
    const draft = { id: 999, accountId: 1, to: '', cc: '', bcc: '', subject: '', text: '\n'.repeat(119 * 1024) }
    expect((await test.post('/api/saveDraft', { argument: draft })).json.error).toBe('This draft no longer exists.')
    const longer = { ...draft, text: '\n'.repeat(121 * 1024) }
    expect((await test.post('/api/saveDraft', { argument: longer })).json.error).toMatch(/too long to save/)
  })

  it('gives an agent token no access to the API', async () => {
    const { json } = await test.post('/api/createAgentConnection', { argument: { label: 'Agent', access: 'organize' } })
    const token = /[\w-]{30,}/.exec(json.value.token ?? JSON.stringify(json.value))![0]
    for (const method of API_METHODS) {
      const answer = await test.post(`/api/${method}`, {}, { cookie: '', authorization: `Bearer ${token}` })
      expect(answer.status, method).toBe(401)
    }
  })

  it.each<[string, Record<string, string>, number]>([
    ['another origin', { origin: 'https://evil.test' }, 403],
    ['another port', { origin: 'http://127.0.0.1:1' }, 403],
    ['an unknown origin', { origin: 'null' }, 403],
    ['another site', { 'sec-fetch-site': 'cross-site' }, 403],
    ['a sibling site', { 'sec-fetch-site': 'same-site' }, 403],
    ['a form', { 'content-type': 'application/x-www-form-urlencoded' }, 415],
    ['a form with plain text', { 'content-type': 'text/plain' }, 415],
    ['a form with a trick', { 'content-type': 'text/plain; application/json' }, 415]
  ])('refuses a request from %s', async (_name, headers, status) => {
    for (const path of ['/api/listAccounts', '/api/logout', '/api/login', '/api/setup']) {
      expect((await test.post(path, {}, headers)).status).toBe(status)
    }
    expect((await test.get('/api/session')).json).toEqual({ state: 'ready' })
  })

  it('refuses a POST that says nothing about where it comes from', async () => {
    const headers = { ...JSON_TYPE, cookie: test.cookie() }
    const answer = await ask(test.server.port, '/api/listAccounts', { method: 'POST', headers, body: '{}' })
    expect(answer.status).toBe(403)
  })

  it('refuses foreign host names, also when the origin fits', async () => {
    const { port } = test.server
    for (const host of ['evil.test', `evil.test:${port}`, '127.0.0.1:1', `127.0.0.1:${port}@evil.test`, 'a/b']) {
      for (const path of ['/', '/api/session', '/api/events', '/mcp']) {
        expect((await test.get(path, { host })).status).toBeGreaterThanOrEqual(400)
      }
      const answer = await test.post('/api/listAccounts', {}, { host, origin: `http://${host}` })
      expect(answer.status).toBeGreaterThanOrEqual(400)
    }
    const host = `localhost:${port}`
    expect((await test.post('/api/listAccounts', {}, { host, origin: `http://${host}` })).status).toBe(200)
  })

  it('never allows other origins to read answers', async () => {
    const answer = await test.get('/api/session', { origin: 'https://evil.test' })
    expect(Object.keys(answer.headers).filter((name) => name.startsWith('access-control'))).toEqual([])
    const preflight = await ask(test.server.port, '/api/listAccounts', {
      method: 'OPTIONS', headers: { origin: 'https://evil.test', 'access-control-request-method': 'POST' }
    })
    expect(preflight.status).toBeGreaterThanOrEqual(400)
  })

  it('limits the size of requests, with and without a length', async () => {
    const body = JSON.stringify({ argument: 'x'.repeat(300 * 1024) })
    expect((await test.post('/api/getMessage', body)).status).toBe(413)
    expect((await test.post('/api/getMessage', body, { 'transfer-encoding': 'chunked' })).status).toBe(413)
    expect((await test.post('/api/login', { password: 'x'.repeat(20_000) })).status).toBe(413)
    expect((await test.post('/api/getMessage', 'not json')).status).toBe(400)
    expect((await test.post('/api/getMessage', '[]')).status).toBe(400)
  })

  it('serves the web client with strict headers', async () => {
    const page = await test.get('/')
    expect(page.text).toContain('<title>Mamail</title>')
    expect(page.headers).toMatchObject({
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY'
    })
    const source = readFileSync(join(import.meta.dirname, '../../src/renderer/index.html'), 'utf8')
    const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(source)![1]!
    // The same policy, without what only development needs, and with the one directive a <meta> cannot have.
    const expected = meta.replace(/ 'sha256-[^']+'/, '').replace(' ws://localhost:*', '')
    expect(page.headers['content-security-policy']).toBe(`${expected}; frame-ancestors 'none'`)

    const script = await test.get('/assets/app-1234.js')
    expect(script.headers).toMatchObject({
      'content-type': 'text/javascript; charset=utf-8', 'cache-control': expect.stringContaining('immutable')
    })
    expect((await test.get('/api/session')).headers).toMatchObject({
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff'
    })
  })

  it('serves nothing but the files of the web client', async () => {
    for (const path of [
      '/../data/secret.key', '/..%2fdata%2fsecret.key', '/%2e%2e/data/secret.key',
      '/assets/..%5c..%5c..%5cdata%5csecret.key', '/assets/%2e%2e%2f%2e%2e%2f%2e%2e%2fdata%2fmamail.db', '//etc/passwd',
      '/C:/Windows/win.ini', '/assets', '/assets/', '/assets/app-1234.js.map', '/assets/app-1234.js%00.html', '/%',
      '/index.html/'
    ]) {
      expect((await test.get(path)).status, path).toBeGreaterThanOrEqual(400)
    }
  })

  it('has a health check that needs no address and tells nothing', async () => {
    const answer = await ask(test.server.port, '/healthz', { headers: { host: 'whatever' } })
    expect([answer.status, answer.text]).toEqual([200, 'ok'])
  })

  it('gives /mcp to agents with a token, but not to websites', async () => {
    const created = await test.post('/api/createAgentConnection', { argument: { label: 'Test', access: 'read' } })
    const { token, url } = created.json.value
    expect(url).toBe(`${origin}/mcp`)
    const call = (headers: Record<string, string>) =>
      ask(test.server.port, '/mcp', {
        method: 'POST',
        headers: { ...JSON_TYPE, accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      })
    const answer = await call({ authorization: `Bearer ${token}` })
    expect(answer.status).toBe(200)
    expect(answer.text).toContain('list_messages')
    expect((await call({})).status).toBe(401)
    // The owner's cookie is no way in.
    expect((await call({ cookie: test.cookie() })).status).toBe(401)
    expect((await call({ authorization: `Bearer ${token}`, origin: 'https://evil.test' })).status).toBe(403)
  })
})

describe('first run', () => {
  let test: TestServer
  afterEach(() => test.stop())

  it('needs the setup code once, and a long password', async () => {
    test = await testServer()
    const { setupCode } = test.server
    expect(setupCode).toMatch(/^([2-9A-Z]{5}-){3}[2-9A-Z]{5}$/)
    expect((await test.get('/api/session')).json).toEqual({ state: 'setup' })
    expect((await test.post('/api/login', { password: PASSWORD })).status).toBe(409)
    expect((await test.post('/api/setup', { setupCode, password: 'too short' })).status).toBe(400)
    expect((await test.post('/api/setup', { setupCode: 'AAAAA-AAAAA-AAAAA-AAAAA', password: PASSWORD })).status).toBe(403)
    expect((await test.post('/api/setup', { password: PASSWORD })).status).toBe(400)
    expect((await test.get('/api/session')).json).toEqual({ state: 'setup' })

    // Typed by hand: lower case and without dashes.
    const typed = setupCode!.toLowerCase().replaceAll('-', '')
    expect((await test.post('/api/setup', { setupCode: typed, password: PASSWORD })).json).toEqual({ ok: true, value: null })
    expect((await test.get('/api/session')).json).toEqual({ state: 'ready' })
    expect((await test.post('/api/setup', { setupCode, password: 'another long password' })).status).toBe(409)
  })

  it('limits guesses of the code, whatever the client claims about its address', async () => {
    test = await testServer()
    const statuses: number[] = []
    for (let i = 0; i < 7; i++) {
      const address = `203.0.113.${i}`
      const headers = { 'x-forwarded-for': address, 'x-real-ip': address, forwarded: `for=${address}` }
      statuses.push((await test.post('/api/setup', { setupCode: 'wrong', password: PASSWORD }, headers)).status)
    }
    expect(statuses).toEqual([403, 403, 403, 403, 403, 429, 429])
    const blocked = await test.post('/api/setup', { setupCode: test.server.setupCode, password: PASSWORD })
    expect(blocked.status).toBe(429)
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0)
  })
})

describe('sessions', () => {
  let test: TestServer
  afterEach(() => test.stop())

  it('ends at logout, and only the password starts a new one', async () => {
    test = await testServer()
    await test.setUp()
    const old = test.cookie()
    const out = await test.post('/api/logout')
    expect(out.headers['set-cookie']![0]).toMatch(/^mamail=;.*Max-Age=0/)
    expect((await test.post('/api/listAccounts', {}, { cookie: old })).status).toBe(401)
    expect((await test.post('/api/login', { password: 'not the password' })).status).toBe(401)
    expect((await test.post('/api/login', { password: PASSWORD })).status).toBe(200)
    expect(test.cookie()).not.toBe(old)
    expect((await test.post('/api/listAccounts')).status).toBe(200)
  }, 20_000)

  it('counts parallel guesses, and stores neither password nor token', async () => {
    test = await testServer()
    await test.setUp()
    const token = test.cookie().split('=')[1]!
    const answers = await Promise.all(
      Array.from({ length: 12 }, () => test.post('/api/login', { password: 'wrong wrong wrong' }, { cookie: '' }))
    )
    expect(answers.filter(({ status }) => status === 401)).toHaveLength(5)
    expect(answers.filter(({ status }) => status === 429)).toHaveLength(7)
    const data = join(test.dir, 'data')
    const stored = readdirSync(data).map((name) => readFileSync(join(data, name)).toString('latin1')).join()
    expect(stored).toContain('scrypt$17$8$1$')
    expect(stored).not.toContain(PASSWORD)
    expect(stored).not.toContain(token)
  }, 20_000)

  it('locks its cookie to https when the public address is https', async () => {
    test = await testServer({ publicUrl: new URL('https://mail.example.com') })
    const answer = await test.post('/api/setup', { setupCode: test.server.setupCode, password: PASSWORD })
    const [name, ...attributes] = answer.headers['set-cookie']![0]!.split('; ')
    expect(name).toMatch(/^__Host-mamail=[\w-]{43}$/)
    expect(attributes.sort()).toEqual(['HttpOnly', 'Max-Age=2592000', 'Path=/', 'SameSite=Strict', 'Secure'])
    expect(answer.headers['strict-transport-security']).toBe('max-age=31536000')
    expect(test.server.url).toBe('https://mail.example.com')
    // Only the public name, except for agents on the same computer.
    const host = `127.0.0.1:${test.server.port}`
    expect((await test.get('/api/session', { host })).status).toBe(403)
    expect((await test.get('/mcp', { host })).status).toBe(401)
  })

  it('hides its cookie from scripts without https too', async () => {
    test = await testServer()
    const answer = await test.post('/api/setup', { setupCode: test.server.setupCode, password: PASSWORD })
    const [name, ...attributes] = answer.headers['set-cookie']![0]!.split('; ')
    expect(name).toMatch(/^mamail=[\w-]{43}$/)
    expect(attributes.sort()).toEqual(['HttpOnly', 'Max-Age=2592000', 'Path=/', 'SameSite=Strict'])
  })
})

describe('events', () => {
  let test: TestServer
  afterEach(() => test.stop())

  const listen = async (): Promise<{ received: () => string; ended: () => boolean; response: IncomingMessage }> => {
    let text = ''
    let ended = false
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const options = {
        host: '127.0.0.1', port: test.server.port, path: '/api/events', agent: false as const, headers: { cookie: test.cookie() }
      }
      httpGet(options, resolve).on('error', reject)
    })
    response.setEncoding('utf8').on('data', (chunk) => (text += chunk))
    response.on('close', () => (ended = true)).on('error', () => {})
    return { received: () => text, ended: () => ended, response }
  }

  it('streams changes and stops at logout', async () => {
    test = await testServer()
    await test.setUp()
    const stream = await listen()
    expect(stream.response.headers).toMatchObject({ 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' })
    await test.post('/api/createAgentConnection', { argument: { label: 'A', access: 'read' } })
    await until(() => stream.received().includes('data: {"type":"agent-changed"}\n\n'), 'the event')
    expect((await test.get('/api/events', { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    await test.post('/api/logout')
    await until(stream.ended, 'the end of the stream')
  })

  it('does not keep the server from closing', async () => {
    test = await testServer()
    await test.setUp()
    const stream = await listen()
    const started = Date.now()
    await test.server.close()
    await until(stream.ended)
    expect(Date.now() - started).toBeLessThan(1500)
    test.server.close = async () => {}
  })
})

it('stores a mail login only in encrypted form, and prints nothing private', async () => {
  const spies = (['log', 'info', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}))
  const key = Buffer.alloc(32, 7)
  const client = { connect: async () => {}, close: () => {}, on: () => {}, off: () => {}, logout: async () => {} }
  const test = await testServer({ secretKey: key.toString('base64') }, { createClient: () => ({ ...client }) as never })
  await test.setUp()
  const answer = await test.post('/api/addAccount', {
    argument: {
      email: 'me@example.org', label: '', username: 'me@example.org', password: 'mail-password-1', provider: 'generic',
      imap: { host: 'imap.example.org', port: 993, secure: true }, smtp: null
    }
  })
  const db = new Database(join(test.dir, 'data', 'mamail.db'), { readonly: true })
  const secret = db.prepare('SELECT secret FROM credentials').pluck().get() as Buffer
  db.close()
  await test.stop()
  const output = JSON.stringify(spies.map((spy) => spy.mock.calls))
  spies.forEach((spy) => spy.mockRestore())
  expect(answer.json).toMatchObject({ ok: true, value: { email: 'me@example.org' } })
  expect(secret.toString('latin1')).not.toContain('mail-password-1')
  expect((await createSecretBox(key).decrypt(secret)).value).toBe('mail-password-1')
  expect(output).not.toMatch(/mail-password-1|example\.org|correct horse/)
})
