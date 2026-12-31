import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { migrate } from '../../src/core/db/migrations'
import { hashPassword, OwnerAuth, SESSION_IDLE, SESSION_LIFETIME, verifyPassword } from '../../src/server/auth'
import { createApp, loopbackOrigins } from '../../src/server/app'
import { isLoopbackHost, loadConfig } from '../../src/server/config'
import { EventHub } from '../../src/server/events'
import { createPublicFetch, createPublicImapClient, createPublicSmtpClient, isPublicAddress } from '../../src/server/network'
import { clientAddress, LoginLimiter, MAX_PER_CLIENT, MAX_TOTAL } from '../../src/server/rate-limit'
import { createSecretBox, KEY_FILE, loadSecretKey } from '../../src/server/secret-box'
import { tempDir } from '../core/helpers'

const CHEAP = { log2N: 4, r: 8, p: 1 }
const MINUTE = 60_000

describe('configuration', () => {
  it('listens on this computer only by default', () => {
    expect(loadConfig({})).toMatchObject({
      host: '127.0.0.1', port: 8425, publicUrl: null, trustedProxies: null, allowPrivateImap: false, insecure: false
    })
  })

  it.each<[string, NodeJS.ProcessEnv, RegExp]>([
    ['a network address without a public one', { MAMAIL_HOST: '0.0.0.0' }, /MAMAIL_PUBLIC_URL/],
    ['the same with the override', { MAMAIL_HOST: '0.0.0.0', MAMAIL_INSECURE_ALLOW_HTTP: 'true' }, /MAMAIL_PUBLIC_URL/],
    ['a network address without https', { MAMAIL_HOST: '192.168.1.5', MAMAIL_PUBLIC_URL: 'http://192.168.1.5:8425' }, /Without HTTPS/],
    ['all IPv6 addresses without https', { MAMAIL_HOST: '::', MAMAIL_PUBLIC_URL: 'http://localhost:8425' }, /Without HTTPS/],
    ['a public address without https', { MAMAIL_PUBLIC_URL: 'http://mail.example.com' }, /Without HTTPS/],
    ['a name that only looks like this computer', { MAMAIL_PUBLIC_URL: 'http://127.evil.test' }, /Without HTTPS/],
    ['a path', { MAMAIL_PUBLIC_URL: 'https://example.com/mail' }, /path/],
    ['another protocol', { MAMAIL_PUBLIC_URL: 'ftp://example.com' }, /full address/],
    ['a bad port', { MAMAIL_PORT: '70000' }, /MAMAIL_PORT/],
    ['a vague switch', { MAMAIL_INSECURE_ALLOW_HTTP: 'maybe' }, /true or false/],
    ['trust in everybody', { MAMAIL_TRUSTED_PROXY: '0.0.0.0/0' }, /MAMAIL_TRUSTED_PROXY/],
    ['a proxy name', { MAMAIL_TRUSTED_PROXY: 'caddy' }, /MAMAIL_TRUSTED_PROXY/]
  ])('refuses %s', (_name, env, message) => {
    expect(() => loadConfig(env)).toThrow(message)
  })

  it('accepts https, and http only with the override', () => {
    const https = { MAMAIL_HOST: '0.0.0.0', MAMAIL_PUBLIC_URL: 'https://mail.example.com' }
    expect(loadConfig(https).insecure).toBe(false)
    const http = { MAMAIL_HOST: '0.0.0.0', MAMAIL_PUBLIC_URL: 'http://nas:8425', MAMAIL_INSECURE_ALLOW_HTTP: 'true' }
    expect(loadConfig(http).insecure).toBe(true)
  })
})

describe('secrets', () => {
  const key = Buffer.alloc(32, 1)
  const box = createSecretBox(key)

  it('returns what was encrypted, and never encrypts the same way twice', async () => {
    const [a, b] = [await box.encrypt('pässword'), await box.encrypt('pässword')]
    expect(a.equals(b)).toBe(false)
    expect(await box.decrypt(a)).toEqual({ value: 'pässword', shouldReEncrypt: false })
  })

  it('refuses every changed byte, a cut value and another key', async () => {
    const secret = await box.encrypt('password')
    for (let i = 0; i < secret.length; i++) {
      const changed = Buffer.from(secret)
      changed[i]! ^= 1
      await expect(box.decrypt(changed)).rejects.toThrow()
      await expect(box.decrypt(secret.subarray(0, i))).rejects.toThrow()
    }
    await expect(createSecretBox(Buffer.alloc(32, 2)).decrypt(secret)).rejects.toThrow()
  })

  describe('key', () => {
    let dir: ReturnType<typeof tempDir>
    beforeEach(() => void (dir = tempDir()))
    afterEach(() => dir.remove())

    it('is created once, for the owner only', () => {
      const warn = vi.fn()
      const created = loadSecretKey(dir.path, null, warn)
      expect(created).toHaveLength(32)
      expect(loadSecretKey(dir.path, null, warn)).toEqual(created)
      if (process.platform !== 'win32') expect(statSync(join(dir.path, KEY_FILE)).mode & 0o777).toBe(0o600)
      expect(warn).not.toHaveBeenCalled()
    })

    it('comes from the environment without touching the disk', () => {
      expect(loadSecretKey(dir.path, key.toString('base64'), vi.fn())).toEqual(key)
      expect(loadSecretKey(dir.path, key.toString('hex'), vi.fn())).toEqual(key)
      expect(existsSync(join(dir.path, KEY_FILE))).toBe(false)
      for (const bad of ['short', 'password'.repeat(8), `${key.toString('base64')}!`]) {
        expect(() => loadSecretKey(dir.path, bad, vi.fn())).toThrow(/32 random bytes/)
      }
    })

    it('is not replaced when it is damaged', () => {
      writeFileSync(join(dir.path, KEY_FILE), 'damaged')
      expect(() => loadSecretKey(dir.path, null, vi.fn())).toThrow(/secret\.key/)
      expect(readFileSync(join(dir.path, KEY_FILE), 'utf8')).toBe('damaged')
    })

    it('warns when it is gone but the database is not', () => {
      writeFileSync(join(dir.path, 'mamail.db'), '')
      const warn = vi.fn()
      loadSecretKey(dir.path, null, warn)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('must be entered again'))
    })
  })
})

describe('owner', () => {
  let now = 1_000_000_000_000
  let db: Database.Database
  let auth: OwnerAuth
  beforeEach(() => {
    db = new Database(':memory:')
    migrate(db)
    auth = new OwnerAuth(db, () => now, CHEAP)
  })
  afterEach(() => void db.close())

  it('checks passwords, also when they are typed on another system', async () => {
    const hash = await hashPassword('caf\u00e9 caf\u00e9 caf\u00e9', CHEAP)
    expect(await verifyPassword('cafe\u0301 cafe\u0301 cafe\u0301', hash)).toBe(true)
    expect(await verifyPassword('cafe cafe cafe', hash)).toBe(false)
    expect(await verifyPassword('x', 'nonsense')).toBe(false)
  })

  it('lets only one of two setups win', async () => {
    const code = auth.setupCode()!
    expect(auth.checkSetupCode(code)).toBe(true)
    const results = await Promise.all([auth.setPassword('first password'), auth.setPassword('second password')])
    expect(results).toEqual([true, false])
    expect(await auth.checkPassword('first password')).toBe(true)
    expect(auth.checkSetupCode(code)).toBe(false)
    expect(auth.setupCode()).toBeNull()
  })

  it('ends sessions that are not used for a week, or after 30 days', () => {
    const idle = auth.createSession().token
    now += SESSION_IDLE - 1
    expect(auth.findSession(idle)).not.toBeNull()
    now += SESSION_IDLE - 1
    const { id } = auth.findSession(idle)!
    now += SESSION_IDLE
    expect(auth.isActive(id)).toBe(false)
    expect(auth.findSession(idle)).toBeNull()

    const busy = auth.createSession().token
    for (let day = 1; day < 30; day++) {
      now += SESSION_LIFETIME / 30
      expect(auth.findSession(busy)).not.toBeNull()
    }
    now += SESSION_LIFETIME / 30
    expect(auth.findSession(busy)).toBeNull()
    auth.createSession()
    expect(db.prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(1)
  })

  it('does not count watching as using', () => {
    const { id } = auth.findSession(auth.createSession().token)!
    now += SESSION_IDLE - 1
    expect(auth.isActive(id)).toBe(true)
    now += 1
    expect(auth.isActive(id)).toBe(false)
  })

  it('forgets password and sessions on a reset', async () => {
    await auth.setPassword('first password')
    const { token } = auth.createSession()
    auth.reset()
    expect(auth.isSetUp).toBe(false)
    expect(auth.findSession(token)).toBeNull()
  })
})

describe('rate limit', () => {
  it('frees a client after a while, and at once after a login', () => {
    let now = 0
    const limiter = new LoginLimiter(() => now)
    for (let i = 0; i < MAX_PER_CLIENT; i++) expect(limiter.take('a')).toBe(0)
    expect(limiter.take('a')).toBe(15 * 60)
    expect(limiter.take('b')).toBe(0)
    now += 15 * MINUTE
    expect(limiter.take('a')).toBe(0)
    limiter.succeeded('a')
    for (let i = 0; i < MAX_PER_CLIENT; i++) expect(limiter.take('a')).toBe(0)
  })

  it('has a limit for all clients together', () => {
    const limiter = new LoginLimiter(() => 0)
    for (let i = 0; i < MAX_TOTAL; i++) expect(limiter.take(`client ${i}`)).toBe(0)
    expect(limiter.take('one more')).toBeGreaterThan(0)
  })

  it('believes X-Forwarded-For only from a trusted proxy, and only its own part', () => {
    const { trustedProxies } = loadConfig({ MAMAIL_TRUSTED_PROXY: '172.18.0.0/16, 10.0.0.1' })
    expect(clientAddress('203.0.113.9', '1.1.1.1', trustedProxies)).toBe('203.0.113.9')
    expect(clientAddress('172.18.0.2', '1.1.1.1', null)).toBe('172.18.0.2')
    expect(clientAddress('::ffff:172.18.0.2', '6.6.6.6, 198.51.100.7', trustedProxies)).toBe('198.51.100.7')
    expect(clientAddress('172.18.0.2', '6.6.6.6, 198.51.100.7, 10.0.0.1', trustedProxies)).toBe('198.51.100.7')
    expect(clientAddress('172.18.0.2', undefined, trustedProxies)).toBe('172.18.0.2')
  })

  it('treats one IPv6 network as one client', () => {
    const client = (address: string): string => clientAddress(address, undefined, null)
    expect(client('2a00:1:2:3::1')).toBe(client('2a00:1:2:3:ffff:1:2:3'))
    expect(client('2a00:1:2:3::1')).not.toBe(client('2a00:1:2:4::1'))
  })
})

describe('event streams', () => {
  it('sends heartbeats, and closes when the session is over', async () => {
    let active = true
    const hub = new EventHub(() => active, 10)
    const reader = hub.open('s').getReader()
    const decoder = new TextDecoder()
    let text = ''
    while (!text.includes('keep-alive')) text += decoder.decode((await reader.read()).value)
    active = false
    while (!(await reader.read()).done);
    expect(hub.size).toBe(0)
    hub.close()
  })

  it('disconnects a client that does not read, and keeps the others', async () => {
    const hub = new EventHub(() => true)
    hub.open('slow')
    const reader = hub.open('fast').getReader()
    for (let i = 0; i < 3000; i++) {
      hub.emit({ type: 'messages-changed', accountId: i })
      await reader.read()
    }
    expect(hub.size).toBe(1)
    for (let i = 0; i < 50; i++) hub.open('many')
    expect(hub.size).toBe(20)
    hub.close()
    expect(hub.size).toBe(0)
  })
})

describe('outgoing connections', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1',
    '2002:7f00:1::', '2001:db8::1', 'localhost', ''
  ])('does not count "%s" as public', (address) => {
    expect(isPublicAddress(address)).toBe(false)
  })

  it.each(['8.8.8.8', '172.32.0.1', '2606:4700::1111', '2a00:1450:4001::1'])('counts %s as public', (address) => {
    expect(isPublicAddress(address)).toBe(true)
  })

  it('never downloads from an address inside the network', async () => {
    const request = vi.fn()
    const load = (url: string, ...addresses: string[]): Promise<Response> =>
      createPublicFetch(
        async () => addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
        request as never
      )(url, {})
    await expect(load('https://autoconfig.evil.test/', '192.168.1.1')).rejects.toThrow()
    await expect(load('https://autoconfig.evil.test/', '8.8.8.8', '127.0.0.1')).rejects.toThrow()
    await expect(load('https://autoconfig.evil.test/')).rejects.toThrow()
    for (const url of ['https://127.0.0.1/', 'https://[::1]/', 'https://0x7f000001/', 'http://example.org/', 'https://example.org:8443/']) {
      await expect(load(url, '8.8.8.8'), url).rejects.toThrow()
    }
    expect(request).not.toHaveBeenCalled()
  })

  it('connects to exactly the address it has checked', async () => {
    const request = vi.fn((_url: URL, _options: { lookup: Function }) => ({ on: () => ({ end: () => {} }) }))
    const checked = [{ address: '8.8.8.8', family: 4 }]
    void createPublicFetch(async () => checked, request as never)('https://example.org/', {})
    await vi.waitFor(() => expect(request).toHaveBeenCalled())
    const answer = vi.fn()
    request.mock.calls[0]![1].lookup('example.org', { all: true }, answer)
    expect(answer).toHaveBeenCalledWith(null, checked)
  })

  it('opens mailboxes on public addresses only', async () => {
    const connect = vi.fn(async () => {})
    const login = { server: { host: 'imap.example.org', port: 993, secure: true }, username: 'a', password: 'b' }
    const open = async (address: string): Promise<string> => {
      const client = { host: 'imap.example.org', connect }
      await createPublicImapClient(() => client as never, async () => [{ address, family: 4 }])(login).connect()
      return client.host
    }
    await expect(open('192.168.1.10')).rejects.toMatchObject({ code: 'ENOTFOUND' })
    expect(connect).not.toHaveBeenCalled()
    expect(await open('8.8.8.8')).toBe('8.8.8.8')
    expect(connect).toHaveBeenCalledOnce()
  })

  it('sends through servers on public addresses only, and connects to the address it checked', async () => {
    const create = vi.fn(async () => ({}) as never)
    const login = { server: { host: 'smtp.example.org', port: 465, secure: true }, username: 'a', password: 'b' }
    const open = (...addresses: string[]): Promise<unknown> =>
      createPublicSmtpClient(create, async () => addresses.map((address) => ({ address, family: 4 })))(login)
    await expect(open('127.0.0.1')).rejects.toMatchObject({ code: 'ENOTFOUND' })
    await expect(open('8.8.8.8', '10.0.0.1')).rejects.toMatchObject({ code: 'ENOTFOUND' })
    expect(create).not.toHaveBeenCalled()
    await open('8.8.8.8')
    expect(create).toHaveBeenCalledWith({ ...login, address: '8.8.8.8' })
  })
})

describe('the loopback address behind a public one', () => {
  const PUBLIC = 'https://mail.example.com'
  const mcp = vi.fn(async () => new Response('reached'))
  const app = createApp({
    origins: () => [PUBLIC],
    localOrigins: (remote) => (isLoopbackHost(remote) ? loopbackOrigins(8425) : []),
    mcp
  })
  const status = async (path: string, remoteAddress: string, headers: Record<string, string>): Promise<number> => {
    const env = { incoming: { socket: { remoteAddress } } }
    return (await app.fetch(new Request(`http://localhost${path}`, { headers }), env as never)).status
  }

  it('opens /mcp for programs on the same computer only', async () => {
    for (const host of ['127.0.0.1:8425', 'localhost:8425', '[::1]:8425']) {
      for (const remote of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) expect(await status('/mcp', remote, { host })).toBe(200)
      // For example from the network of a container, or from a proxy that passes on a forged header.
      for (const remote of ['172.17.0.1', '203.0.113.5', '::ffff:192.168.1.2', '']) {
        expect(await status('/mcp', remote, { host, 'x-forwarded-for': '127.0.0.1' })).toBe(403)
      }
    }
    expect(await status('/mcp', '203.0.113.5', { host: 'mail.example.com' })).toBe(200)
  })

  it('opens nothing else, and no other name', async () => {
    mcp.mockClear()
    for (const path of ['/', '/api/session', '/api/events', '/mcp/', '/mcp/x', '//mcp', '/api/../api/session?/mcp']) {
      expect(await status(path, '127.0.0.1', { host: '127.0.0.1:8425' }), path).toBe(403)
    }
    for (const host of ['evil.test', 'evil.test:8425', '127.0.0.1', '127.0.0.1:1']) {
      expect(await status('/mcp', '127.0.0.1', { host })).toBe(403)
    }
    expect(await status('/mcp', '127.0.0.1', { host: '127.0.0.1:8425', origin: 'https://evil.test' })).toBe(403)
    expect(mcp).not.toHaveBeenCalled()
  })
})
