/** Contract between the main process (mail engine) and the renderer (UI). */

export type ProviderId =
  | 'gmail'
  | 'hostinger'
  | 'titan'
  | 'yahoo'
  | 'icloud'
  | 'outlook'
  | 'generic'

export type FolderRole =
  | 'inbox'
  | 'sent'
  | 'drafts'
  | 'archive'
  | 'junk'
  | 'trash'
  | 'all'
  | 'other'

/** How an account proves who it is: a password typed into the app, or a sign-in on Microsoft's own page. */
export type SignInMethod = 'password' | 'microsoft'

export type AccountStatus = 'idle' | 'syncing' | 'error' | 'auth-error'

export interface Account {
  id: number
  email: string
  label: string
  provider: ProviderId
  signIn: SignInMethod
  /** CSS hex color used to mark this account's messages. */
  color: string
  status: AccountStatus
  lastError: string | null
  lastSyncAt: number | null
}

export interface Folder {
  id: number
  accountId: number
  path: string
  name: string
  role: FolderRole
  unread: number
}

export interface MessageSummary {
  id: number
  accountId: number
  folderId: number
  subject: string
  fromName: string
  fromAddress: string
  /** Epoch milliseconds. */
  date: number
  snippet: string
  seen: boolean
  flagged: boolean
  hasAttachments: boolean
}

export interface EmailAddress {
  name: string
  address: string
}

export interface AttachmentInfo {
  filename: string
  mimeType: string
  size: number
}

export interface MessageDetail extends MessageSummary {
  to: EmailAddress[]
  cc: EmailAddress[]
  /** UNTRUSTED raw HTML. The renderer must sanitize and sandbox it. Inline cid: images are already data: URLs. */
  html: string | null
  text: string | null
  attachments: AttachmentInfo[]
}

export type MessageView =
  | { kind: 'unified'; filter: 'all' | 'unread' | 'flagged' }
  | { kind: 'folder'; folderId: number }

export interface MessageCursor {
  date: number
  id: number
}

export interface MessageQuery {
  view: MessageView
  limit: number
  /** Return messages older than this one. */
  before?: MessageCursor
}

export interface MessagePage {
  messages: MessageSummary[]
  next: MessageCursor | null
}

export interface ServerSettings {
  host: string
  port: number
  /** true = implicit TLS. false = STARTTLS, which is then required. */
  secure: boolean
}

export interface DiscoveredSettings {
  provider: ProviderId
  imap: ServerSettings | null
  /** Unused until sending is added; stored with the account. */
  smtp: ServerSettings | null
  signIn: SignInMethod
  /** False when Mamail cannot sign in to this provider, or Microsoft sign-in is not set up. */
  supported: boolean
  /** What the user has to do, e.g. create an app password. */
  hint: string | null
  helpUrl: string | null
}

export interface AddAccountInput {
  email: string
  label: string
  /** Login name; usually the email address. */
  username: string
  password: string
  provider: ProviderId
  imap: ServerSettings
  smtp: ServerSettings | null
}

export interface MicrosoftSignInInput {
  /** The address the user typed. Microsoft decides which mailbox the sign-in really belongs to. */
  email: string
  /** Empty = use the address of the mailbox. */
  label: string
  /** Lets the user pick an account in the browser instead of suggesting the typed one. */
  chooseAccount: boolean
}

export interface SignInAgainInput {
  accountId: number
  chooseAccount: boolean
}

export type MicrosoftSignInResult =
  | { status: 'done'; account: Account }
  /** Nothing is saved yet. confirmMicrosoftSignIn adds mailbox, cancelMicrosoftSignIn forgets it. */
  | { status: 'different-address'; signedInAs: string; mailbox: string }
  /** Only when signing in again: this is not the account that was added. Nothing was changed. */
  | { status: 'wrong-account'; signedInAs: string }
  | { status: 'cancelled' }

export interface UpdatePasswordInput {
  accountId: number
  password: string
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string }

export type MailEvent =
  | { type: 'accounts-changed' }
  | { type: 'folders-changed'; accountId: number }
  | { type: 'messages-changed'; accountId: number }

/** Exposed to the renderer as window.mamail. Every call resolves; failures are Result errors. */
export interface MamailApi {
  discoverSettings(email: string): Promise<Result<DiscoveredSettings>>
  /** Verifies the login before saving anything. */
  addAccount(input: AddAccountInput): Promise<Result<Account>>
  /** Opens the system browser and resolves when the user is done there, which can take minutes. */
  signInWithMicrosoft(input: MicrosoftSignInInput): Promise<Result<MicrosoftSignInResult>>
  /** Accepts the sign-in that was answered with 'different-address'. */
  confirmMicrosoftSignIn(): Promise<Result<MicrosoftSignInResult>>
  /** Stops whatever Microsoft sign-in is open. Harmless when there is none. */
  cancelMicrosoftSignIn(): Promise<Result<null>>
  /** Renews the sign-in of a Microsoft account and keeps its mail. */
  signInAgain(input: SignInAgainInput): Promise<Result<MicrosoftSignInResult>>
  /** Verifies the new password before saving it, and keeps the mail. */
  updatePassword(input: UpdatePasswordInput): Promise<Result<Account>>
  /** Removes local data only; never touches mail on the server. */
  removeAccount(accountId: number): Promise<Result<null>>
  listAccounts(): Promise<Result<Account[]>>
  listFolders(): Promise<Result<Folder[]>>
  listMessages(query: MessageQuery): Promise<Result<MessagePage>>
  getMessage(messageId: number): Promise<Result<MessageDetail>>
  /** Omit accountId to sync every account. */
  syncNow(accountId?: number): Promise<Result<null>>
  /** Opens http, https or mailto links in the system default app. */
  openExternal(url: string): Promise<Result<null>>
  /** Returns an unsubscribe function. */
  onEvent(listener: (event: MailEvent) => void): () => void
}

export const IPC = {
  discoverSettings: 'mamail:discoverSettings',
  addAccount: 'mamail:addAccount',
  signInWithMicrosoft: 'mamail:signInWithMicrosoft',
  confirmMicrosoftSignIn: 'mamail:confirmMicrosoftSignIn',
  cancelMicrosoftSignIn: 'mamail:cancelMicrosoftSignIn',
  signInAgain: 'mamail:signInAgain',
  updatePassword: 'mamail:updatePassword',
  removeAccount: 'mamail:removeAccount',
  listAccounts: 'mamail:listAccounts',
  listFolders: 'mamail:listFolders',
  listMessages: 'mamail:listMessages',
  getMessage: 'mamail:getMessage',
  syncNow: 'mamail:syncNow',
  openExternal: 'mamail:openExternal',
  event: 'mamail:event'
} as const
