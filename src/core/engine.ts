import type { Database } from 'better-sqlite3'
import type {
  Account,
  AccountStatus,
  ActionResult,
  ActivityEntry,
  AddAccountInput,
  AddDraftAttachmentInput,
  ApplyActionInput,
  CreateDraftInput,
  DiscoveredSettings,
  Draft,
  EmailAddress,
  Folder,
  MailEvent,
  MessageDetail,
  MessagePage,
  MessageQuery,
  MicrosoftSignInInput,
  MicrosoftSignInResult,
  RemoveDraftAttachmentInput,
  SaveDraftInput,
  SearchInput,
  SignInAgainInput,
  UpdatePasswordInput,
  UpdateSendingInput
} from '@shared/types'
import { MailActions } from './actions'
import { AccountActions, DEFAULT_ACTION_TIMEOUTS, type ActionTimeouts } from './actions/account-actions'
import { Credentials, type SecretBox } from './credentials'
import { MailStore, type StoredAccount } from './db/store'
import { discoverSettings, type DiscoveryDeps } from './discovery'
import { MicrosoftAccounts } from './oauth/accounts'
import { MICROSOFT_ENDPOINTS, SIGN_IN_TIMEOUT, type MicrosoftConfig } from './oauth/config'
import { NOT_SET_UP } from './oauth/errors'
import { DEFAULT_SENDING_CONFIG, Outbox, sendingState, type SendingConfig } from './sending'
import { composeFrom } from './sending/compose'
import { describeSendFailure } from './sending/errors'
import { People } from './sending/people'
import { createSmtpClient, type SmtpClient, type SmtpClientFactory } from './sending/smtp'
import { AccountSync, DEFAULT_SYNC_CONFIG, type SyncConfig } from './sync/account-sync'
import { parseBody } from './sync/body'
import { BodyReader } from './sync/body-reader'
import { createImapClient, type ImapClientFactory, type ReadOnlyImapClient } from './sync/client'
import { describeFailure } from './sync/errors'
import { EventThrottle } from './sync/events'
import { Lock } from './sync/lock'
import { UserError } from './user-error'

export interface EngineOptions {
  databaseFile: string
  secretBox: SecretBox
  onEvent: (event: MailEvent) => void
  /** The app only passes the client ID and how to open the browser; the rest is replaced in tests. */
  microsoft?: Partial<MicrosoftConfig>
  discovery?: DiscoveryDeps
  /** Replaced in tests only. Deliberately not derived from any user input or stored setting. */
  createClient?: ImapClientFactory
  /** The same for the connections that send mail. */
  createSmtp?: SmtpClientFactory
  sending?: Partial<SendingConfig>
  config?: Partial<SyncConfig>
  actionTimeouts?: Partial<ActionTimeouts>
  eventWindowMs?: number
}

interface Runtime {
  status: AccountStatus
  lastError: string | null
  sync: AccountSync
  reader: BodyReader
  actions: AccountActions
}

/** Everything the app can do with mail. Knows nothing about Electron. */
export class MailEngine {
  /** For the parts of Mamail that keep their own tables. Closed by stop(), and only there. */
  readonly database: Database
  private readonly store: MailStore
  private readonly actions: MailActions
  private readonly credentials: Credentials
  private readonly microsoft: MicrosoftAccounts
  private readonly events: EventThrottle
  private readonly outbox: Outbox
  private readonly people: People
  private readonly createSmtp: SmtpClientFactory
  private readonly createClient: ImapClientFactory
  private readonly config: SyncConfig
  private readonly runtimes = new Map<number, Runtime>()
  private readonly opening = new Map<number, Promise<void>>()
  private readonly adding = new Set<string>()
  private readonly updating = new Set<number>()
  private stopped = false

  constructor(private readonly options: EngineOptions) {
    this.store = new MailStore(options.databaseFile)
    this.database = this.store.db
    this.credentials = new Credentials(options.secretBox, this.store)
    this.events = new EventThrottle(options.onEvent, options.eventWindowMs ?? 400)
    this.createClient = options.createClient ?? createImapClient
    this.createSmtp = options.createSmtp ?? createSmtpClient
    this.people = new People(this.store)
    this.outbox = new Outbox({
      database: this.database,
      config: { ...DEFAULT_SENDING_CONFIG, ...options.sending },
      account: (accountId) => this.store.getAccount(accountId),
      withSmtp: (account, run) => this.withSmtp(account, run),
      keepCopy: (account, message, messageIds) => this.keepSentCopy(account, message, messageIds),
      emit: (event) => this.events.emit(event)
    })
    this.config = { ...DEFAULT_SYNC_CONFIG, ...options.config }
    this.actions = new MailActions({
      store: this.store,
      account: (accountId) => this.runtimes.get(accountId)?.actions,
      onMessages: (accountId) => this.mailChanged(accountId),
      onActivity: () => this.events.emit({ type: 'activity-changed' })
    })
    this.microsoft = new MicrosoftAccounts({
      config: {
        clientId: '',
        openBrowser: () => Promise.reject(new Error('No browser')),
        endpoints: MICROSOFT_ENDPOINTS,
        timeoutMs: SIGN_IN_TIMEOUT,
        ...options.microsoft
      },
      store: this.store,
      credentials: this.credentials,
      createClient: this.createClient,
      createSmtp: this.createSmtp,
      onSendingLost: (accountId) => {
        this.store.setCanSend(accountId, false)
        this.events.emit({ type: 'accounts-changed' })
      },
      activate: (accountId) => this.restartAccount(accountId)
    })
  }

  start(): void {
    this.outbox.start()
    for (const account of this.store.listAccounts()) this.startAccount(account)
  }

  async stop(): Promise<void> {
    this.stopped = true
    // First, while everything it needs still works.
    await this.outbox.stop()
    this.events.close()
    await this.microsoft.stop()
    const runtimes = [...this.runtimes.values()]
    for (const { reader } of runtimes) reader.close()
    await Promise.all(runtimes.flatMap(({ sync, actions }) => [sync.stop(), actions.close()]))
    await Promise.allSettled(this.opening.values())
    this.store.close()
  }

  async discoverSettings(email: string): Promise<DiscoveredSettings> {
    const found = await discoverSettings(email, this.options.discovery)
    return found.signIn === 'microsoft' && !this.microsoft.available
      ? { ...found, supported: false, hint: NOT_SET_UP }
      : found
  }

  signInWithMicrosoft(input: MicrosoftSignInInput): Promise<MicrosoftSignInResult> {
    return this.microsoft.signIn(input)
  }

  confirmMicrosoftSignIn(): Promise<MicrosoftSignInResult> {
    return this.microsoft.confirm()
  }

  cancelMicrosoftSignIn(): null {
    this.microsoft.cancel()
    return null
  }

  signInAgain(input: SignInAgainInput): Promise<MicrosoftSignInResult> {
    return this.microsoft.signInAgain(input)
  }

  async updatePassword({ accountId, password }: UpdatePasswordInput): Promise<Account> {
    const account = this.requireAccount(accountId)
    if (account.signIn !== 'password') throw new UserError('This account does not use a password.')
    if (this.updating.has(accountId)) throw new UserError('This password is already being updated.')
    this.updating.add(accountId)
    try {
      await this.credentials.assertAvailable()
      // Google shows app passwords in groups of four, and the spaces are not part of them.
      const secret = account.provider === 'gmail' ? password.replace(/\s/g, '') : password
      await this.verifyLogin({ ...account, password: secret })
      const encrypted = await this.credentials.encrypt(secret)
      this.requireAccount(accountId)
      this.credentials.save(accountId, encrypted)
      return await this.restartAccount(accountId)
    } finally {
      this.updating.delete(accountId)
    }
  }

  /** The name and the server that mail of this account is sent with. */
  async updateSending({ accountId, senderName, smtp }: UpdateSendingInput): Promise<Account> {
    const account = this.requireAccount(accountId)
    if (account.signIn === 'microsoft' && smtp) {
      throw new UserError('Microsoft accounts always use the server of Microsoft for sending.')
    }
    if (smtp && JSON.stringify(smtp) !== JSON.stringify(account.smtp)) {
      const password = await this.credentials.load(accountId)
      try {
        const client = await this.createSmtp({ server: smtp, username: account.username, password })
        await client.verify()
      } catch (error) {
        throw new UserError(describeSendFailure(error, { provider: account.provider, email: account.email, personal: false }))
      }
      this.requireAccount(accountId)
    }
    this.store.saveSending(accountId, senderName, smtp)
    this.events.emit({ type: 'accounts-changed' })
    return this.toAccount(this.requireAccount(accountId))
  }

  private async withSmtp<T>(account: StoredAccount, run: (client: SmtpClient) => Promise<T>): Promise<T> {
    if (account.signIn === 'microsoft') return this.microsoft.withSmtp(account, run)
    const password = await this.credentials.load(account.id)
    return run(await this.createSmtp({ server: account.smtp!, username: account.username, password }))
  }

  /** The mail is already sent, so whatever goes wrong here is only a warning. */
  private async keepSentCopy(account: StoredAccount, message: Buffer, messageIds: string[]): Promise<string | null> {
    const runtime = this.runtimes.get(account.id)
    this.people.forget()
    try {
      const folder = this.store.listFolders().find(({ accountId, role }) => accountId === account.id && role === 'sent')
      if (account.provider !== 'gmail') {
        if (!runtime || !folder) {
          return 'The mail was sent, but Mamail found no Sent folder in this account, so there may be no copy of it.'
        }
        await runtime.actions.keepSentCopy(folder, message, messageIds)
      }
      return null
    } catch {
      return 'The mail was sent, but Mamail could not save a copy in the Sent folder.'
    } finally {
      runtime?.sync.syncNow()
    }
  }

  listDrafts(): Draft[] {
    return this.outbox.list()
  }

  async createDraft(input: CreateDraftInput): Promise<Draft> {
    if (input.kind === 'new') {
      const { id: accountId } = this.requireAccount(input.accountId)
      const empty = { to: '', cc: '', bcc: '', subject: '', text: '', inReplyTo: null, references: [], attachments: [] }
      return this.outbox.create({ kind: 'new', accountId, ...empty })
    }
    const { source, accountId } = await this.downloadSource(input.messageId)
    const own = this.store.listAccounts().flatMap(({ email, username }) => [email, username])
    const draft = await composeFrom(input.kind, source, { accountId, own })
    // The account may have been removed during the download.
    this.requireAccount(accountId)
    return this.outbox.create(draft)
  }

  saveDraft(input: SaveDraftInput): Draft {
    return this.outbox.save(input)
  }

  addDraftAttachment(input: AddDraftAttachmentInput): Draft {
    return this.outbox.addAttachment(input)
  }

  removeDraftAttachment(input: RemoveDraftAttachmentInput): Draft {
    return this.outbox.removeAttachment(input)
  }

  discardDraft(draftId: number): null {
    return this.outbox.discard(draftId)
  }

  sendDraft(draftId: number): Draft {
    return this.outbox.send(draftId)
  }

  cancelSend(draftId: number): Draft {
    return this.outbox.cancel(draftId)
  }

  suggestRecipients(text: string): EmailAddress[] {
    return this.people.suggest(text)
  }

  async addAccount(input: AddAccountInput): Promise<Account> {
    const key = input.email.toLowerCase()
    if (this.store.hasEmail(input.email) || this.adding.has(key)) {
      throw new UserError('This account has already been added.')
    }
    this.adding.add(key)
    try {
      // First, so that a password we could not store is not sent anywhere either.
      await this.credentials.assertAvailable()
      const { password, ...account } = input
      await this.verifyLogin(input)
      const stored = this.store.addAccount(account, await this.credentials.encrypt(password))
      this.startAccount(stored)
      this.events.emit({ type: 'accounts-changed' })
      return this.toAccount(stored)
    } finally {
      this.adding.delete(key)
    }
  }

  private async verifyLogin(
    input: Pick<AddAccountInput, 'imap' | 'username' | 'password' | 'provider'>
  ): Promise<void> {
    const client = this.createClient({ server: input.imap, username: input.username, password: input.password })
    try {
      await client.connect()
    } catch (error) {
      throw new UserError(describeFailure(error, input.provider).message)
    } finally {
      client.close()
    }
  }

  async removeAccount(accountId: number): Promise<null> {
    this.requireAccount(accountId)
    const runtime = this.runtimes.get(accountId)
    this.runtimes.delete(accountId)
    runtime?.reader.close()
    this.microsoft.forget(accountId)
    await Promise.all([runtime?.sync.stop(), runtime?.actions.close()])
    this.store.removeAccount(accountId)
    this.people.forget()
    this.events.emit({ type: 'drafts-changed' })
    this.events.emit({ type: 'activity-changed' })
    this.events.emit({ type: 'accounts-changed' })
    this.events.emit({ type: 'folders-changed', accountId })
    this.events.emit({ type: 'messages-changed', accountId })
    return null
  }

  listAccounts(): Account[] {
    return this.store.listAccounts().map((account) => this.toAccount(account))
  }

  listFolders(): Folder[] {
    return this.store.listFolders()
  }

  listMessages(query: MessageQuery): MessagePage {
    return this.store.listMessages(query)
  }

  searchMessages(input: SearchInput): MessagePage {
    return this.store.search(input)
  }

  /** Changes mail on the server. What failed is in the result; only a request that makes no sense rejects. */
  applyAction(input: ApplyActionInput, actor: ActivityEntry['actor']): Promise<ActionResult> {
    return this.actions.apply(input, actor)
  }

  /** Changes back only what the action really changed. */
  undoAction(activityId: number, actor: ActivityEntry['actor']): Promise<ActionResult> {
    return this.actions.undo(activityId, actor)
  }

  listActivity(): ActivityEntry[] {
    return this.actions.list()
  }

  private mailChanged(accountId: number): void {
    this.events.emit({ type: 'messages-changed', accountId })
    this.events.emit({ type: 'folders-changed', accountId })
  }

  async getMessage(messageId: number): Promise<MessageDetail> {
    if (!this.store.getBody(messageId)) {
      let download = this.opening.get(messageId)
      if (!download) {
        download = this.downloadBody(messageId).finally(() => this.opening.delete(messageId))
        this.opening.set(messageId, download)
      }
      await download
    }
    const message = this.store.getMessage(messageId)
    const body = this.store.getBody(messageId)
    if (!message || !body) throw new UserError('This message no longer exists.')
    return { ...message, ...body }
  }

  /** The complete message as it is on the server. */
  private async downloadSource(messageId: number): Promise<{ source: Buffer; accountId: number; snippet: string }> {
    const message = this.store.getMessage(messageId)
    const runtime = message && this.runtimes.get(message.accountId)
    if (!message || !runtime) throw new UserError('This message no longer exists.')

    let source: Buffer | null
    try {
      const before = this.store.locations(messageId)
      source = await runtime.reader.read(before)
      // An action may have moved the message while it was being looked for.
      const now = source ? before : this.store.locations(messageId)
      if (JSON.stringify(now) !== JSON.stringify(before)) source = await runtime.reader.read(now)
    } catch (error) {
      const provider = this.store.getAccount(message.accountId)?.provider
      throw new UserError(`The message could not be downloaded. ${describeFailure(error, provider).message}`)
    }
    if (!source) {
      runtime.sync.syncNow()
      throw new UserError('This message was moved or deleted on the server.')
    }
    return { source, accountId: message.accountId, snippet: message.snippet }
  }

  private async downloadBody(messageId: number): Promise<void> {
    const { source, accountId, snippet } = await this.downloadSource(messageId)
    let parsed: Awaited<ReturnType<typeof parseBody>>
    try {
      parsed = await parseBody(source)
    } catch {
      throw new UserError('This message is damaged and cannot be displayed.')
    }
    const saved = this.store.saveBody(messageId, parsed.body, parsed.snippet, parsed.searchText)
    if (saved && !snippet && parsed.snippet) {
      this.events.emit({ type: 'messages-changed', accountId })
    }
  }

  /** Returns once the sync is requested; progress is visible in the account status and events. */
  syncNow(accountId?: number): null {
    if (accountId !== undefined) this.requireAccount(accountId)
    for (const [id, { sync }] of this.runtimes) {
      if (accountId === undefined || id === accountId) sync.syncNow()
    }
    return null
  }

  private requireAccount(accountId: number): StoredAccount {
    const account = this.store.getAccount(accountId)
    if (!account) throw new UserError('This account no longer exists.')
    return account
  }

  /** Starts an account, or starts it over with its new login. Mail that is already here stays. */
  private async restartAccount(accountId: number): Promise<Account> {
    const old = this.runtimes.get(accountId)
    old?.reader.close()
    await Promise.all([old?.sync.stop(), old?.actions.close()])
    // The account or the whole app may have been closed while waiting.
    const account = this.requireAccount(accountId)
    if (!this.stopped) this.startAccount(account)
    this.events.emit({ type: 'accounts-changed' })
    return this.toAccount(account)
  }

  private startAccount(account: StoredAccount): void {
    const accountId = account.id
    const connect = async (): Promise<ReadOnlyImapClient> =>
      account.signIn === 'microsoft'
        ? this.microsoft.connect(account)
        : this.createClient({
            server: account.imap,
            username: account.username,
            password: await this.credentials.load(accountId)
          })

    const lock = new Lock()
    const runtime: Runtime = {
      status: 'idle',
      lastError: null,
      reader: new BodyReader(connect),
      actions: new AccountActions({
        accountId,
        provider: account.provider,
        store: this.store,
        lock,
        createClient: connect,
        timeouts: { ...DEFAULT_ACTION_TIMEOUTS, ...this.options.actionTimeouts },
        onChange: () => this.mailChanged(accountId),
        syncNow: () => runtime.sync.syncNow(),
        findStrays: () => runtime.sync.findStrays()
      }),
      sync: new AccountSync({
        accountId,
        provider: account.provider,
        store: this.store,
        config: this.config,
        createClient: connect,
        lock,
        onStatus: (status, error, syncedAt) => {
          // Keep showing the last error while retrying, until a sync really succeeds.
          if (status !== 'syncing') runtime.lastError = error
          runtime.status = status
          if (syncedAt !== undefined) this.store.setLastSync(accountId, syncedAt)
          this.events.emit({ type: 'accounts-changed' })
        },
        onFolders: () => this.events.emit({ type: 'folders-changed', accountId }),
        onMessages: () => this.events.emit({ type: 'messages-changed', accountId })
      })
    }
    this.runtimes.set(accountId, runtime)
    runtime.sync.start()
  }

  private toAccount(account: StoredAccount): Account {
    const runtime = this.runtimes.get(account.id)
    return {
      id: account.id,
      email: account.email,
      label: account.label,
      provider: account.provider,
      signIn: account.signIn,
      senderName: account.senderName,
      sending: sendingState(account),
      smtp: account.signIn === 'microsoft' ? null : account.smtp,
      color: account.color,
      status: runtime?.status ?? 'idle',
      lastError: runtime?.lastError ?? null,
      lastSyncAt: account.lastSyncAt
    }
  }
}
