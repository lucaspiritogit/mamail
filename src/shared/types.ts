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
  /** The name that recipients see next to the address. May be empty. */
  senderName: string
  /** 'sign-in-again': Microsoft has not allowed Mamail to send yet. 'no-server': the SMTP server is not known. */
  sending: 'ready' | 'sign-in-again' | 'no-server'
  /** The server for sending. Always null for Microsoft accounts, which need no choice. */
  smtp: ServerSettings | null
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
  /** For sending; stored with the account. */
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

export type MessageAction =
  | { kind: 'mark-read' | 'mark-unread' | 'star' | 'unstar' | 'archive' | 'trash' }
  /** Only to a folder of the same account. */
  | { kind: 'move'; folderId: number }

/** Mamail never deletes mail for good: 'trash' moves it to the trash folder. */
export interface ApplyActionInput {
  /** 1 to 200 messages, of any accounts. */
  messageIds: number[]
  action: MessageAction
}

export interface ActionResult {
  /** For undoAction. Null when nothing was changed. */
  activityId: number | null
  changed: number
  failed: { messageId: number; error: string }[]
}

export interface ActivityEntry {
  id: number
  at: number
  /** Who did it: the user, or the agent connection or run named here. */
  actor: { kind: 'user' } | { kind: 'agent'; label: string }
  action: MessageAction['kind']
  /** Name of the target folder for 'move'. */
  target: string | null
  count: number
  /** Up to three subjects, to recognize the entry. */
  subjects: string[]
  canUndo: boolean
  undone: boolean
}

export interface SearchInput {
  /** Words in the subject, sender, preview, or the text of mail that was opened before. */
  text: string
  accountId?: number
  limit: number
  before?: MessageCursor
}

/** What an agent may do. 'organize' adds every MessageAction to reading. Nothing allows sending or deleting for good. */
export type AgentAccess = 'read' | 'organize'

/** An outside agent, such as Claude Code or Claude Desktop, that connects to Mamail over MCP. */
export interface AgentConnection {
  id: number
  label: string
  access: AgentAccess
  createdAt: number
  lastUsedAt: number | null
}

export interface CreateAgentConnectionInput {
  label: string
  access: AgentAccess
}

export interface NewAgentConnection {
  connection: AgentConnection
  /** Shown once and stored only as a hash. */
  token: string
  /** Address of the MCP endpoint, e.g. http://127.0.0.1:8425/mcp. */
  url: string
}

/** The Claude Code installed next to Mamail. Its login is its own: Mamail never sees, asks for or stores it. */
export interface AgentStatus {
  installed: boolean
  version: string | null
  /** What to do before runs can work, in plain language. Null when nothing is known to be wrong. */
  problem: string | null
}

export type AgentRunKind = 'briefing' | 'organize' | 'ask'

export interface StartAgentRunInput {
  kind: AgentRunKind
  /** The question for 'ask'; optional extra wishes for the others. */
  prompt: string
}

export interface AgentRun {
  id: number
  kind: AgentRunKind
  prompt: string
  status: 'running' | 'done' | 'failed' | 'cancelled'
  startedAt: number
  finishedAt: number | null
  /** UNTRUSTED Markdown: written by a model that has read untrusted mail. Never render it as raw HTML or load images from it. */
  text: string | null
  error: string | null
}

export type ComposeKind = 'new' | 'reply' | 'reply-all' | 'forward'

export type CreateDraftInput =
  | { kind: 'new'; accountId: number }
  /** The account, recipients, subject and quoted text follow from the message. 'forward' also takes its attachments along. */
  | { kind: 'reply' | 'reply-all' | 'forward'; messageId: number }

export interface DraftAttachment {
  id: number
  filename: string
  mimeType: string
  size: number
}

/** Drafts are kept by Mamail only, not on the mail server. Text only: Mamail does not write HTML mail. */
export interface Draft {
  id: number
  accountId: number
  kind: ComposeKind
  /** As typed, separated by commas or semicolons, and possibly unfinished. Checked when sending. */
  to: string
  cc: string
  bcc: string
  subject: string
  text: string
  attachments: DraftAttachment[]
  updatedAt: number
  /**
   * 'queued' waits for sendAt and can still be cancelled. 'sending' cannot.
   * 'unconfirmed': the connection broke at the end, so the mail may or may not have been sent. Never sent again by itself. Editing does not end this.
   */
  status: 'editing' | 'queued' | 'sending' | 'unconfirmed'
  sendAt: number | null
  /** Why the last attempt to send failed. */
  error: string | null
}

export interface SaveDraftInput {
  id: number
  accountId: number
  to: string
  cc: string
  bcc: string
  subject: string
  text: string
}

export interface AddDraftAttachmentInput {
  draftId: number
  filename: string
  mimeType: string
  /** Base64. All attachments of a draft together may have MAX_ATTACHMENT_BYTES before encoding. */
  data: string
}

export interface RemoveDraftAttachmentInput {
  draftId: number
  attachmentId: number
}

/** Common mail servers refuse messages over 25 MB, and base64 adds a third. */
export const MAX_ATTACHMENT_BYTES = 18 * 1024 * 1024

export interface UpdateSendingInput {
  accountId: number
  senderName: string
  /** Checked with the login of the account before it is saved. Must be null for Microsoft accounts. */
  smtp: ServerSettings | null
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string }

export type MailEvent =
  | { type: 'accounts-changed' }
  | { type: 'folders-changed'; accountId: number }
  | { type: 'messages-changed'; accountId: number }
  | { type: 'activity-changed' }
  | { type: 'drafts-changed' }
  /** The mail was accepted for delivery. warning: what went wrong afterwards, such as saving the copy in Sent. */
  | { type: 'mail-sent'; draftId: number; accountId: number; subject: string; warning: string | null }
  | { type: 'agent-changed' }
  /** Only where the browser cannot come back to Mamail by itself (web client): show the code and the link. */
  | { type: 'microsoft-code'; userCode: string; verificationUrl: string }

/** Exposed to the renderer as window.mamail in the desktop app and over HTTP in the web client. Every call resolves; failures are Result errors. */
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
  /** Changes mail on the server. Partial success is possible, see failed. */
  applyAction(input: ApplyActionInput): Promise<Result<ActionResult>>
  undoAction(activityId: number): Promise<Result<ActionResult>>
  /** Newest first, at most 100. */
  listActivity(): Promise<Result<ActivityEntry[]>>
  /** Newest first, across all folders except trash and junk. */
  searchMessages(input: SearchInput): Promise<Result<MessagePage>>
  /** Newest first. */
  listDrafts(): Promise<Result<Draft[]>>
  createDraft(input: CreateDraftInput): Promise<Result<Draft>>
  /** Only while the draft is not queued or being sent. */
  saveDraft(input: SaveDraftInput): Promise<Result<Draft>>
  addDraftAttachment(input: AddDraftAttachmentInput): Promise<Result<Draft>>
  removeDraftAttachment(input: RemoveDraftAttachmentInput): Promise<Result<Draft>>
  /** Deletes it for good. Not while it is being sent. */
  discardDraft(draftId: number): Promise<Result<null>>
  /** Checks the saved draft and queues it for a few seconds. Follow it with 'drafts-changed' and 'mail-sent'. */
  sendDraft(draftId: number): Promise<Result<Draft>>
  /** Back to editing. Fails when it is too late. */
  cancelSend(draftId: number): Promise<Result<Draft>>
  /** At most 8 people from earlier mail whose name or address matches, the most likely first. */
  suggestRecipients(text: string): Promise<Result<EmailAddress[]>>
  updateSending(input: UpdateSendingInput): Promise<Result<Account>>
  listAgentConnections(): Promise<Result<AgentConnection[]>>
  createAgentConnection(input: CreateAgentConnectionInput): Promise<Result<NewAgentConnection>>
  revokeAgentConnection(connectionId: number): Promise<Result<null>>
  getAgentStatus(): Promise<Result<AgentStatus>>
  /** One run at a time. Returns once it has started; follow it with 'agent-changed' and listAgentRuns. */
  startAgentRun(input: StartAgentRunInput): Promise<Result<AgentRun>>
  cancelAgentRun(runId: number): Promise<Result<null>>
  /** Newest first, at most 50. */
  listAgentRuns(): Promise<Result<AgentRun[]>>
  /** Opens http, https or mailto links in the system default app. */
  openExternal(url: string): Promise<Result<null>>
  /** Returns an unsubscribe function. */
  onEvent(listener: (event: MailEvent) => void): () => void
}

/** Every method of MamailApi that takes at most one argument and returns a Result. */
export type ApiMethod = Exclude<keyof MamailApi, 'onEvent'>

/** The single list behind IPC channels (mamail:NAME) and HTTP routes (POST /api/NAME). */
export const API_METHODS = [
  'discoverSettings', 'addAccount', 'signInWithMicrosoft', 'confirmMicrosoftSignIn', 'cancelMicrosoftSignIn',
  'signInAgain', 'updatePassword', 'removeAccount', 'listAccounts', 'listFolders', 'listMessages', 'getMessage',
  'syncNow', 'applyAction', 'undoAction', 'listActivity', 'searchMessages', 'listDrafts', 'createDraft',
  'saveDraft', 'addDraftAttachment', 'removeDraftAttachment', 'discardDraft', 'sendDraft', 'cancelSend',
  'suggestRecipients', 'updateSending', 'listAgentConnections',
  'createAgentConnection', 'revokeAgentConnection', 'getAgentStatus', 'startAgentRun', 'cancelAgentRun',
  'listAgentRuns', 'openExternal'
] as const satisfies readonly ApiMethod[]

export const ipcChannel = (method: ApiMethod): string => `mamail:${method}`
export const IPC_EVENT = 'mamail:event'
/** The desktop app sends this to the page before it closes. The page adds promises to detail: false = not saved. */
export const LEAVE_EVENT = 'mamail:leave'
