import type { Account, MicrosoftSignInInput, MicrosoftSignInResult, SignInAgainInput } from '@shared/types'
import type { Credentials } from '../credentials'
import type { MailStore, StoredAccount } from '../db/store'
import { presetForDomain } from '../discovery/presets'
import type { ImapClientFactory, ReadOnlyImapClient } from '../sync/client'
import { describeFailure, isLoginRefused, isRefusal, MICROSOFT_IMAP_REFUSED } from '../sync/errors'
import { UserError } from '../user-error'
import { AccessTokens } from './access-tokens'
import { isPersonal, type MicrosoftConfig } from './config'
import type { SmtpClient, SmtpClientFactory } from '../sending/smtp'
import { isSmtpLoginRefused } from '../sending/errors'
import { NOT_SET_UP, OAuthError, SIGN_IN_TO_SEND, SignInCancelled, StaleTokenError } from './errors'
import { authorize, type Identity, type SignedIn } from './microsoft'

const CONFIRM_TIMEOUT = 10 * 60_000

export interface MicrosoftAccountsDeps {
  config: MicrosoftConfig
  store: MailStore
  credentials: Credentials
  createClient: ImapClientFactory
  createSmtp: SmtpClientFactory
  /** Microsoft no longer lets this account send. Reading is not affected. */
  onSendingLost: (accountId: number) => void
  /** Starts syncing a saved account, or starts over with its new sign-in. */
  activate: (accountId: number) => Promise<Account>
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/**
 * Which address the opened mailbox goes by. A Microsoft account can use a Gmail address, for
 * example, as its sign-in name. That is not the address of its mailbox, so the typed one is kept.
 */
export function mailboxAddress(identity: Identity, typed: string): { address: string; matches: boolean } {
  if (identity.addresses.some((address) => same(address, typed))) return { address: typed, matches: true }
  const own = identity.addresses.find((address) => {
    const preset = presetForDomain(address.slice(address.lastIndexOf('@') + 1).toLowerCase())
    return !preset || preset.signIn === 'microsoft'
  })
  return { address: own ?? typed, matches: false }
}

const unique = (names: string[]): string[] =>
  names.filter((name, index) => names.findIndex((other) => same(other, name)) === index)

/** Adding and renewing Microsoft accounts. One sign-in at a time; a new one replaces the one before. */
export class MicrosoftAccounts {
  private readonly tokens: AccessTokens
  private flow: { abort: AbortController; done: Promise<unknown> } | null = null
  /** A finished sign-in with an unexpected address. Waits in memory until the user decides. */
  private pending: { signedIn: SignedIn; input: MicrosoftSignInInput; timer: NodeJS.Timeout } | null = null

  constructor(private readonly deps: MicrosoftAccountsDeps) {
    this.tokens = new AccessTokens(deps.config, deps.credentials)
  }

  get available(): boolean {
    return this.deps.config.clientId !== ''
  }

  signIn(input: MicrosoftSignInInput): Promise<MicrosoftSignInResult> {
    return this.run(async (signal) => {
      if (this.deps.store.hasEmail(input.email)) throw new UserError('This account has already been added.')
      const signedIn = await authorize(this.deps.config, { loginHint: input.email, chooseAccount: input.chooseAccount }, signal)
      const { address, matches } = mailboxAddress(signedIn.identity, input.email)
      if (matches) return this.add(signedIn, input, signal)
      if (signal.aborted) throw new SignInCancelled()
      const timer = setTimeout(() => this.dropPending(), CONFIRM_TIMEOUT)
      timer.unref()
      this.pending = { signedIn, input, timer }
      return { status: 'different-address', signedInAs: signedIn.identity.name, mailbox: address }
    })
  }

  /** The user says that the address Microsoft reported belongs to the mailbox they want. */
  confirm(): Promise<MicrosoftSignInResult> {
    const { pending } = this
    return this.run((signal) => {
      if (!pending) throw new UserError('This sign-in is no longer open. Start again.')
      return this.add(pending.signedIn, pending.input, signal)
    })
  }

  signInAgain({ accountId, chooseAccount }: SignInAgainInput): Promise<MicrosoftSignInResult> {
    return this.run(async (signal) => {
      const account = this.require(accountId)
      const { identity, tokens, canSend } = await authorize(
        this.deps.config,
        { loginHint: account.username, chooseAccount },
        signal
      )
      if (identity.id !== account.microsoftId) return { status: 'wrong-account', signedInAs: identity.name }
      const username = await this.openMailbox([account.username, ...identity.addresses, account.email], tokens, signal)
      const secret = await this.deps.credentials.encrypt(tokens.refreshToken)
      if (signal.aborted) throw new SignInCancelled()
      this.require(accountId)
      this.deps.store.saveLogin(accountId, username, canSend, secret)
      this.tokens.replace(accountId, tokens)
      return { status: 'done', account: await this.deps.activate(accountId) }
    })
  }

  cancel(): void {
    this.flow?.abort.abort()
    this.dropPending()
  }

  /** Opens connections for an account that is already saved. */
  async connect(account: StoredAccount): Promise<ReadOnlyImapClient> {
    const token = await this.tokens.get(account.id)
    const client = this.deps.createClient({ server: this.deps.config.endpoints.imap, username: account.username, ...token })
    const connect = client.connect.bind(client)
    client.connect = async () => {
      try {
        await connect()
      } catch (error) {
        if (isLoginRefused(error) && this.tokens.reject(account.id, token.accessToken)) throw new StaleTokenError()
        throw error
      }
    }
    return client
  }

  /** Runs with a client that is not connected yet, and once more with a new token when the login is refused. */
  async withSmtp<T>(account: StoredAccount, run: (client: SmtpClient) => Promise<T>): Promise<T> {
    const { endpoints } = this.deps.config
    const server = isPersonal(account.microsoftId) ? endpoints.smtpPersonal : endpoints.smtpWork
    const attempt = async (again: boolean): Promise<T> => {
      const { accessToken } = await this.sendingToken(account.id)
      const client = await this.deps.createSmtp({ server, username: account.username, accessToken })
      try {
        return await run(client)
      } catch (error) {
        const stale = isSmtpLoginRefused(error) && this.tokens.reject(account.id, accessToken, 'smtp')
        if (stale && again) return attempt(false)
        throw error
      }
    }
    return attempt(true)
  }

  private async sendingToken(accountId: number): Promise<{ accessToken: string }> {
    try {
      return await this.tokens.get(accountId, 'smtp')
    } catch (error) {
      if (!(error instanceof OAuthError) || error.kind !== 'auth') throw error
      this.deps.onSendingLost(accountId)
      throw new OAuthError('auth', SIGN_IN_TO_SEND)
    }
  }

  forget(accountId: number): void {
    this.tokens.forget(accountId)
  }

  async stop(): Promise<void> {
    this.cancel()
    this.tokens.close()
    await this.flow?.done
  }

  private run(action: (signal: AbortSignal) => Promise<MicrosoftSignInResult>): Promise<MicrosoftSignInResult> {
    this.cancel()
    const previous = this.flow?.done
    const abort = new AbortController()
    const result = (async (): Promise<MicrosoftSignInResult> => {
      await previous
      try {
        if (abort.signal.aborted) throw new SignInCancelled()
        if (!this.available) throw new UserError(NOT_SET_UP)
        // First, so that nobody signs in only to learn that the result cannot be kept.
        await this.deps.credentials.assertAvailable()
        return await action(abort.signal)
      } catch (error) {
        if (error instanceof SignInCancelled || abort.signal.aborted) return { status: 'cancelled' }
        throw error instanceof OAuthError ? new UserError(error.message) : error
      }
    })()
    this.flow = { abort, done: result.catch(() => undefined) }
    return result
  }

  private dropPending(): void {
    if (this.pending) clearTimeout(this.pending.timer)
    this.pending = null
  }

  private require(accountId: number): StoredAccount {
    const account = this.deps.store.getAccount(accountId)
    if (!account) throw new UserError('This account no longer exists.')
    if (account.signIn !== 'microsoft') throw new UserError('This account does not use Microsoft sign-in.')
    return account
  }

  private async add(
    { identity, tokens, canSend }: SignedIn,
    { email, label }: MicrosoftSignInInput,
    signal: AbortSignal
  ): Promise<MicrosoftSignInResult> {
    const { store, credentials, config } = this.deps
    const known = store.listAccounts().find((account) => account.microsoftId === identity.id)
    if (known) throw new UserError(`This mailbox has already been added as ${known.email}.`)

    const username = await this.openMailbox([...identity.addresses, email], tokens, signal)
    const address = same(username, email) ? email : mailboxAddress(identity, email).address
    const secret = await credentials.encrypt(tokens.refreshToken)
    if (signal.aborted) throw new SignInCancelled()
    if (store.hasEmail(address)) throw new UserError(`${address} has already been added.`)
    const { id } = store.addAccount(
      {
        email: address,
        label: label || address,
        username,
        provider: 'outlook',
        signIn: 'microsoft',
        microsoftId: identity.id,
        imap: config.endpoints.imap,
        smtp: null,
        canSend
      },
      secret
    )
    this.tokens.replace(id, tokens)
    return { status: 'done', account: await this.deps.activate(id) }
  }

  /** Proves that the mailbox can be read, and finds out which of its names the mail server accepts. */
  private async openMailbox(
    usernames: string[],
    { accessToken, expiresAt }: SignedIn['tokens'],
    signal: AbortSignal
  ): Promise<string> {
    for (const username of unique(usernames)) {
      if (signal.aborted) throw new SignInCancelled()
      const client = this.deps.createClient({
        server: this.deps.config.endpoints.imap,
        username,
        accessToken,
        expiresAt
      })
      const close = (): void => client.close()
      signal.addEventListener('abort', close, { once: true })
      try {
        await client.connect()
        // Exchange can accept the login of a mailbox without IMAP and refuse the first command instead.
        await client.mailboxOpen('INBOX', { readOnly: true })
        return username
      } catch (error) {
        if (signal.aborted) throw new SignInCancelled()
        const { authenticationFailed } = error as { authenticationFailed?: boolean }
        const refused = authenticationFailed ? isLoginRefused(error) : isRefusal(error)
        if (!refused) throw new UserError(describeFailure(error, 'outlook').message)
      } finally {
        signal.removeEventListener('abort', close)
        client.close()
      }
    }
    throw new UserError(MICROSOFT_IMAP_REFUSED)
  }
}
