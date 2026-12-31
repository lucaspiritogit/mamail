import type { Credentials } from '../credentials'
import type { MicrosoftConfig, TokenUse } from './config'
import { SignInCancelled } from './errors'
import { refreshTokens, type TokenSet } from './microsoft'

/** A connection closes five minutes before its token expires, so this leaves it some time to work. */
const REFRESH_BEFORE = 10 * 60_000

export interface AccessToken {
  accessToken: string
  expiresAt: number
}

interface Entry extends AccessToken {
  refreshAt: number
  served: number
}

const toEntry = ({ accessToken, expiresAt }: TokenSet): Entry => ({
  accessToken,
  expiresAt,
  refreshAt: expiresAt - Math.min(REFRESH_BEFORE, (expiresAt - Date.now()) / 2),
  served: 0
})

type Key = `${TokenUse}:${number}`

const USES: TokenUse[] = ['imap', 'smtp']

/**
 * Access tokens live here, in memory only. Refresh tokens are stored encrypted by Credentials. Reading and
 * sending have access tokens of their own, but share the refresh token.
 */
export class AccessTokens {
  private readonly entries = new Map<Key, Entry>()
  private readonly refreshing = new Map<Key, { abort: AbortController; result: Promise<Entry> }>()
  /** Rotated refresh tokens that could not be saved yet. They are newer than the stored ones. */
  private readonly unsaved = new Map<number, string>()
  private closed = false

  constructor(
    private readonly config: MicrosoftConfig,
    private readonly credentials: Credentials
  ) {}

  /** A token that is valid for a while. Callers that ask at the same time share one refresh. */
  async get(accountId: number, use: TokenUse = 'imap'): Promise<AccessToken> {
    if (this.closed) throw new SignInCancelled()
    const key: Key = `${use}:${accountId}`
    let entry = this.entries.get(key)
    if (!entry || Date.now() >= entry.refreshAt) {
      let running = this.refreshing.get(key)
      if (!running) {
        const abort = new AbortController()
        // One after the other, because each refresh may replace the refresh token that both use.
        const other = this.refreshing.get(`${use === 'imap' ? 'smtp' : 'imap'}:${accountId}`)?.result
        const started = { abort, result: this.refresh(accountId, use, abort.signal, other) }
        const finish = (): void => {
          if (this.refreshing.get(key) === started) this.refreshing.delete(key)
        }
        started.result.then(finish, finish)
        this.refreshing.set(key, started)
        running = started
      }
      entry = await running.result
    }
    entry.served++
    return { accessToken: entry.accessToken, expiresAt: entry.expiresAt }
  }

  /** The mail server refused this token. Returns true when a different one may do better. */
  reject(accountId: number, accessToken: string, use: TokenUse = 'imap'): boolean {
    const key: Key = `${use}:${accountId}`
    const entry = this.entries.get(key)
    if (entry?.accessToken !== accessToken) return true
    this.entries.delete(key)
    return entry.served > 1
  }

  /** Takes over the tokens of a new sign-in, whose refresh token has just been saved. */
  replace(accountId: number, tokens: TokenSet): void {
    this.forget(accountId)
    this.entries.set(`imap:${accountId}`, toEntry(tokens))
  }

  /** Also stops a running refresh, so that it cannot overwrite what comes next. */
  forget(accountId: number): void {
    for (const use of USES) {
      this.refreshing.get(`${use}:${accountId}`)?.abort.abort()
      this.refreshing.delete(`${use}:${accountId}`)
      this.entries.delete(`${use}:${accountId}`)
    }
    this.unsaved.delete(accountId)
  }

  close(): void {
    this.closed = true
    for (const key of [...this.refreshing.keys(), ...this.entries.keys()]) this.forget(Number(key.split(':')[1]))
  }

  private async refresh(
    accountId: number,
    use: TokenUse,
    signal: AbortSignal,
    after: Promise<unknown> | undefined
  ): Promise<Entry> {
    if (after) await after.catch(() => undefined)
    if (signal.aborted) throw new SignInCancelled()
    const unsaved = this.unsaved.get(accountId)
    const current = unsaved ?? (await this.credentials.load(accountId, 'microsoft'))
    const tokens = await refreshTokens(this.config, current, use, signal)
    if (signal.aborted) throw new SignInCancelled()
    const entry = toEntry(tokens)
    this.entries.set(`${use}:${accountId}`, entry)

    const newest = tokens.refreshToken ?? current
    if (newest !== current || unsaved !== undefined) {
      this.unsaved.set(accountId, newest)
      try {
        const secret = await this.credentials.encrypt(newest)
        // From here on nothing is awaited, so a newer sign-in cannot get in between.
        if (!signal.aborted) {
          this.credentials.save(accountId, secret)
          this.unsaved.delete(accountId)
        }
      } catch {
        // Kept in memory; the next refresh uses it and tries to save again.
      }
    }
    return entry
  }
}
