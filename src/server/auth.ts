import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import { sameSecret } from '../core/oauth/loopback'

export const MIN_PASSWORD = 12
export const MAX_PASSWORD = 1024

const DAY = 24 * 60 * 60_000
export const SESSION_LIFETIME = 30 * DAY
export const SESSION_IDLE = 7 * DAY
const TOUCH_EVERY = 60_000

/** 128 MB and a few hundred milliseconds per guess, as OWASP recommends. Stored with each hash, so it can grow later. */
const COST = { log2N: 17, r: 8, p: 1 }
const HASH_BYTES = 32

const derive = (password: string, salt: Buffer, { log2N, r, p }: typeof COST): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const options: ScryptOptions = { N: 2 ** log2N, r, p, maxmem: 256 * 1024 * 1024 }
    scrypt(password.normalize('NFC'), salt, HASH_BYTES, options, (error, key) => (error ? reject(error) : resolve(key)))
  })

export async function hashPassword(password: string, cost = COST): Promise<string> {
  const salt = randomBytes(16)
  const hash = await derive(password, salt, cost)
  return ['scrypt', cost.log2N, cost.r, cost.p, salt.toString('base64'), hash.toString('base64')].join('$')
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, log2N, r, p, salt, hash] = stored.split('$')
  if (kind !== 'scrypt' || !salt || !hash) return false
  const expected = Buffer.from(hash, 'base64')
  const actual = await derive(password, Buffer.from(salt, 'base64'), { log2N: Number(log2N), r: Number(r), p: Number(p) })
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

// Without letters and digits that look alike.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ'
const createCode = (): string =>
  Array.from({ length: 20 }, (_, i) => (i && i % 5 === 0 ? '-' : '') + CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')
const plainCode = (code: string): string => code.toUpperCase().replace(/[^0-9A-Z]/g, '')

const hashToken = (token: string): Buffer => createHash('sha256').update(token).digest()

export interface Session {
  /** Names the session inside the server. The token itself is only in the cookie. */
  id: string
}

/** The one owner of this server: password, setup code and browser sessions. */
export class OwnerAuth {
  /** Only in memory: a restart prints a new one. */
  private code: string | null = null
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
    private readonly cost = COST
  ) {}

  get isSetUp(): boolean {
    return this.db.prepare('SELECT 1 FROM owner WHERE id = 1').get() !== undefined
  }

  /** Null once a password is set. */
  setupCode(): string | null {
    if (this.isSetUp) return null
    return (this.code ??= createCode())
  }

  checkSetupCode(code: string): boolean {
    return this.code !== null && !this.isSetUp && sameSecret(plainCode(code), plainCode(this.code))
  }

  /** Returns false when somebody else was faster. */
  async setPassword(password: string): Promise<boolean> {
    const hash = await this.oneAtATime(() => hashPassword(password, this.cost))
    const { changes } = this.db
      .prepare('INSERT INTO owner (id, password_hash, changed_at) VALUES (1, ?, ?) ON CONFLICT DO NOTHING')
      .run(hash, this.now())
    if (changes > 0) this.code = null
    return changes > 0
  }

  async checkPassword(password: string): Promise<boolean> {
    const stored = this.db.prepare('SELECT password_hash FROM owner WHERE id = 1').pluck().get() as string | undefined
    return stored !== undefined && this.oneAtATime(() => verifyPassword(password, stored))
  }

  createSession(): { token: string; maxAge: number } {
    const now = this.now()
    const token = randomBytes(32).toString('base64url')
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ? OR last_used_at <= ?').run(now, now - SESSION_IDLE)
    this.db
      .prepare('INSERT INTO sessions (token_hash, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(hashToken(token), now, now, now + SESSION_LIFETIME)
    return { token, maxAge: SESSION_LIFETIME / 1000 }
  }

  findSession(token: string | undefined): Session | null {
    if (!token || token.length > 100) return null
    const id = hashToken(token).toString('hex')
    const lastUsed = this.lastUse(id)
    if (lastUsed === null) return null
    if (this.now() - lastUsed >= TOUCH_EVERY) {
      this.db.prepare('UPDATE sessions SET last_used_at = ? WHERE token_hash = ?').run(this.now(), Buffer.from(id, 'hex'))
    }
    return { id }
  }

  /** Does not count as using it, so an open event stream alone does not keep a session alive. */
  isActive(id: string): boolean {
    return this.lastUse(id) !== null
  }

  endSession(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(Buffer.from(id, 'hex'))
  }

  /** For an owner who forgot the password. Mail and accounts stay. */
  reset(): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM sessions').run()
      this.db.prepare('DELETE FROM owner').run()
    })()
  }

  private lastUse(id: string): number | null {
    const now = this.now()
    const found = this.db
      .prepare('SELECT last_used_at FROM sessions WHERE token_hash = ? AND expires_at > ? AND last_used_at > ?')
      .pluck()
      .get(Buffer.from(id, 'hex'), now, now - SESSION_IDLE) as number | undefined
    return found ?? null
  }

  /** Every hash takes a lot of memory, so parallel requests must not add up. The rate limit keeps the queue short. */
  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work)
    this.queue = result.catch(() => undefined)
    return result
  }
}
