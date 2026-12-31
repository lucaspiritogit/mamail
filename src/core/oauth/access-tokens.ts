import type { Credentials } from '../credentials'
import type { MicrosoftConfig } from './config'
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

/** Access tokens live here, in memory only. Refresh tokens are stored encrypted by Credentials. */
export class AccessTokens {
  private readonly entries = new Map<number, Entry>()
  private readonly refreshing = new Map<number, { abort: AbortController; result: Promise<Entry> }>()
  /** Rotated refresh tokens that could not be saved yet. They are newer than the stored ones. */
  private readonly unsaved = new Map<number, string>()
  private closed = false

  constructor(
    private readonly config: MicrosoftConfig,
    private readonly credentials: Credentials
  ) {}

  /** A token that is valid for a while. Callers that ask at the same time share one refresh. */
  async get(accountId: number): Promise<AccessToken> {
    if (this.closed) throw new SignInCancelled()
    let entry = this.entries.get(accountId)
    if (!entry || Date.now() >= entry.refreshAt) {
      let running = this.refreshing.get(accountId)
      if (!running) {
        const abort = new AbortController()
        const started = { abort, result: this.refresh(accountId, abort.signal) }
        const finish = (): void => {
          if (this.refreshing.get(accountId) === started) this.refreshing.delete(accountId)
        }
        started.result.then(finish, finish)
        this.refreshing.set(accountId, started)
        running = started
      }
      entry = await running.result
    }
    entry.served++
    return { accessToken: entry.accessToken, expiresAt: entry.expiresAt }
  }

  /** The mail server refused this token. Returns true when a different one may do better. */
  reject(accountId: number, accessToken: string): boolean {
    const entry = this.entries.get(accountId)
    if (entry?.accessToken !== accessToken) return true
    this.entries.delete(accountId)
    return entry.served > 1
  }

  /** Takes over the tokens of a new sign-in, whose refresh token has just been saved. */
  replace(accountId: number, tokens: TokenSet): void {
    this.forget(accountId)
    this.entries.set(accountId, toEntry(tokens))
  }

  /** Also stops a running refresh, so that it cannot overwrite what comes next. */
  forget(accountId: number): void {
    this.refreshing.get(accountId)?.abort.abort()
    this.refreshing.delete(accountId)
    this.entries.delete(accountId)
    this.unsaved.delete(accountId)
  }

  close(): void {
    this.closed = true
    for (const id of new Set([...this.refreshing.keys(), ...this.entries.keys()])) this.forget(id)
  }

  private async refresh(accountId: number, signal: AbortSignal): Promise<Entry> {
    const unsaved = this.unsaved.get(accountId)
    const current = unsaved ?? (await this.credentials.load(accountId, 'microsoft'))
    const tokens = await refreshTokens(this.config, current, signal)
    if (signal.aborted) throw new SignInCancelled()
    const entry = toEntry(tokens)
    this.entries.set(accountId, entry)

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
