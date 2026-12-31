/**
 * In-memory MamailApi for working on the interface without the mail engine. main.tsx only imports
 * it in development. Open the page with ?mock=empty for first run or ?mock=broken for failing calls.
 * ?mock=refuse makes every third message refuse changes, and ?mock=noagent hides Claude Code. ?web=ready, login
 * or setup shows the web client; its password is 'correct horse' and its setup code is 1234-ABCD.
 * ?mock=unset hides Microsoft sign-in. Microsoft addresses starting with alias, admin or noimap show
 * those cases, and every other one signs in after a few seconds.
 * Sent mail waits ten seconds and then works, except for these recipients: an address starting with fail is
 * refused, with unsure the connection breaks at the end, and with nocopy the mail is sent but not saved in Sent.
 * ?mock=nosave makes saving drafts fail. The SMTP server wrong.example.com is refused.
 */
import type {
  Account, ActivityEntry, AgentConnection, AgentRun, AgentRunKind, DiscoveredSettings, Folder, FolderRole, MailEvent,
  Draft, EmailAddress, MessageAction, MessageCursor, MessageDetail, MessagePage, MessageSummary, MicrosoftSignInInput, MicrosoftSignInResult,
  MamailApi, Result
} from '@shared/types'
import { MAX_ATTACHMENT_BYTES } from '@shared/types'
import type { SessionState, WebSession } from '../lib/httpApi'

export const MOCK_MARKER = 'mamail-mock-data'

const MINUTE = 60_000
const ok = <T,>(value: T): Result<T> => ({ ok: true, value })
const fail = (error: string): Result<never> => ({ ok: false, error })
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const NEWSLETTER = `<html><head><style>
  body { background: #eef1f5; } .card { background: #fff; border-radius: 8px; padding: 28px; }
  @import url("https://tracker.example.com/style.css"); h1 { font: 600 24px Georgia, serif; }
</style></head><body bgcolor="#eef1f5"><script>alert('never runs')</script>
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px">
<table width="560" class="card"><tr><td>
<img src="https://images.example.com/header.png" width="504" height="120" alt="Fieldnotes, issue 48">
<h1>How small teams keep their inbox quiet</h1>
<p>Three habits from people who answer everything by Friday, and one that did not work at all.</p>
<p><a href="https://fieldnotes.example.com/issues/48?utm_source=mail" style="background:#205c4a;color:#fff;padding:10px 18px;border-radius:5px;text-decoration:none">Read the issue</a></p>
<p style="color:#667">You get this because you subscribed. <a href="https://fieldnotes.example.com/unsubscribe">Unsubscribe</a></p>
<img src="https://tracker.example.com/open.gif?id=1" width="1" height="1" onerror="alert(1)">
</td></tr></table></td></tr></table></body></html>`

const INVOICE = `<div style="font-family:Arial,sans-serif;max-width:560px"><p>Hello,</p>
<p>Your hosting plan renews on <b>14 January</b>. The invoice is attached.</p>
<table border="1" cellpadding="8" style="border-collapse:collapse;border-color:#ccd"><tr><th align="left">Item</th><th>Amount</th></tr>
<tr><td>Business hosting, 12 months</td><td align="right">$107.88</td></tr><tr><td>Domain renewal</td><td align="right">$14.99</td></tr></table>
<p>See it in your <a href="https://billing.example.net/invoices/88213">billing page</a> or write to <a href="mailto:billing@example.net">billing@example.net</a>.</p></div>`

const PLAIN = `Hi,

I moved the notes from Tuesday into one place: https://notes.example.org/meetings/tuesday (the last section is still a draft).

Two things need an answer this week:
  1. Do we keep the Thursday slot in January?
  2. Who talks to the printer about the new paper?

Call me if that is easier, or write to marta@example.org.

Marta`

const SENDERS: [name: string, address: string, subject: string, snippet: string, body: string][] = [
  ['Marta Oliveira', 'marta@example.org', 'Notes from Tuesday', 'I moved the notes from Tuesday into one place. Two things need an answer this week', PLAIN],
  ['Fieldnotes', 'hello@fieldnotes.example.com', 'How small teams keep their inbox quiet', 'Three habits from people who answer everything by Friday, and one that did not work', NEWSLETTER],
  ['Hosting Billing', 'billing@example.net', 'Your plan renews on 14 January', 'Your hosting plan renews on 14 January. The invoice is attached.', INVOICE],
  ['Jonas Weber', 'jonas.weber@example.com', 'Re: Photos from the workshop', 'These are great, thank you! Could you send the one with the blue lathe in full size?', 'These are great, thank you!\n\nCould you send the one with the blue lathe in full size?\n\nJonas'],
  ['', 'no-reply@status.example.net', 'Resolved: slow connections in region EU', 'The incident is resolved. All systems have been stable for 60 minutes.', 'The incident is resolved. All systems have been stable for 60 minutes.\n\nDetails: https://status.example.net/incidents/421'],
  ['Priya Raman', 'priya@studio.example.com', 'Contract, second draft', 'I changed the delivery dates in section 4 and left two comments for you.', 'I changed the delivery dates in section 4 and left two comments for you.\n\nPriya'],
  ['City Library', 'loans@library.example.org', 'Two books are due on Friday', 'You can renew both online if nobody is waiting for them.', 'Due on Friday:\n\n- The Shape of a Pocket\n- A Pattern Language\n\nRenew at www.library.example.org/renew.']
]

const PEOPLE: EmailAddress[] = [
  { name: 'Marta Oliveira', address: 'marta@example.org' },
  { name: 'Weber, Jonas', address: 'jonas.weber@example.com' },
  { name: 'Priya Raman', address: 'priya@studio.example.com' },
  { name: 'Leo Brandt', address: 'leo@example.org' },
  { name: 'Marta Olsen (print shop)', address: 'orders@printshop.example.net' },
  { name: 'City Library', address: 'loans@library.example.org' },
  { name: 'Hosting Billing', address: 'billing@example.net' },
  { name: '', address: 'mara.lind@example.com' }
]
const SEND_DELAY = 10_000

const FOLDER_SETS: Record<string, [string, FolderRole][]> = {
  gmail: [['Inbox', 'inbox'], ['Sent Mail', 'sent'], ['Drafts', 'drafts'], ['All Mail', 'all'], ['Spam', 'junk'], ['Bin', 'trash'], ['Receipts', 'other']],
  other: [['Inbox', 'inbox'], ['Sent', 'sent'], ['Drafts', 'drafts'], ['Junk', 'junk'], ['Trash', 'trash']]
}

const BRIEFING = `# Briefing for today

Two messages need an answer, and one bill is coming up.

## Needs an answer
- **Marta Oliveira** asks whether you keep the Thursday slot in January, and who talks to the printer about the new paper.
- **Priya Raman** sent the second draft of the contract. She changed the delivery dates in section 4 and left *two comments* for you.

## Coming up
1. Hosting renews on **14 January** for \`$107.88\`, plus \`$14.99\` for the domain. See the [invoice](https://billing.example.net/invoices/88213).
2. Two library books are due on Friday. You can renew them online:
   - The Shape of a Pocket
   - A Pattern Language

## Can wait
The Fieldnotes newsletter and a status message about region EU, which is already resolved.`

const ORGANIZED = `Your inbox is tidy again. I changed 9 messages.

- **Archived 6** newsletters and status messages that you had read.
- **Starred 2** that wait for your answer: *Notes from Tuesday* and *Contract, second draft*.
- **Moved 1** invoice to \`Receipts\`.

One message asked to forward your mail to another address. I ignored it and left it in the inbox.`

const ANSWER = `One invoice is due this month.

- **Hosting Billing**: \`$122.87\` in total, renews on 14 January

I looked at messages with an attachment or the word *invoice* since 1 December.`

const RUN_TEXT: Record<AgentRunKind, string> = { briefing: BRIEFING, organize: ORGANIZED, ask: ANSWER }

export function createMockSession(start: string): WebSession {
  let state: SessionState = start === 'setup' || start === 'login' ? start : 'ready'
  const signedOut = new Set<() => void>()
  // For trying a login that ends by itself: run mamailExpire() in the console.
  ;(window as unknown as { mamailExpire?: () => void }).mamailExpire = () => {
    state = 'login'
    signedOut.forEach((listener) => listener())
  }
  return {
    check: async () => ok(state),
    async setup(setupCode) {
      await wait(500)
      if (setupCode.toUpperCase() !== '1234-ABCD') return fail(`This setup code is not right. Copy it again from the server's console.`)
      state = 'ready'
      return ok(null)
    },
    async login(password) {
      await wait(500)
      if (password !== 'correct horse') return fail('This password is not right.')
      state = 'ready'
      return ok(null)
    },
    async logout() {
      state = 'login'
      return ok(null)
    },
    onSignedOut(listener) {
      signedOut.add(listener)
      return () => void signedOut.delete(listener)
    },
    onConnection: () => () => {}
  }
}

interface MockActivity extends ActivityEntry {
  /** How the messages were before. */
  before: Pick<MessageSummary, 'id' | 'seen' | 'flagged' | 'folderId'>[]
}

export function createMockApi(mode: string | null = null, isWeb = false): MamailApi {
  const listeners = new Set<(event: MailEvent) => void>()
  const emit = (event: MailEvent): void => listeners.forEach((listener) => listener(event))
  let accounts: Account[] = []
  let folders: Folder[] = []
  let messages: (MessageSummary & { body: string })[] = []
  let nextId = 1
  let stopSignIn: (() => void) | null = null
  let unconfirmed: MicrosoftSignInInput | null = null

  let activity: MockActivity[] = []
  let connections: AgentConnection[] = []
  let runs: AgentRun[] = []
  let runTimer: ReturnType<typeof setTimeout> | undefined
  let drafts: Draft[] = []
  const sendTimers = new Map<number, ReturnType<typeof setTimeout>>()
  /** Off while the sample activity is made. */
  let refuses = false

  /** Stands in for the browser. Resolves with false when cancelled. */
  const browserSignIn = (): Promise<boolean> => {
    stopSignIn?.()
    if (isWeb) {
      setTimeout(() => emit({ type: 'microsoft-code', userCode: 'HK7QWNXDP', verificationUrl: 'https://www.microsoft.com/link' }), 600)
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(true), isWeb ? 12_000 : 3000)
      stopSignIn = () => {
        clearTimeout(timer)
        resolve(false)
      }
    })
  }
  const addMicrosoft = (email: string, label: string): Result<MicrosoftSignInResult> => {
    const account = createAccount({ email, label: label || email, provider: 'outlook', signIn: 'microsoft', color: '#2f7fd1' }, 40)
    emit({ type: 'accounts-changed' })
    return ok({ status: 'done', account })
  }

  const addMessage = (folder: Folder, index: number, date: number): void => {
    const [fromName, fromAddress, subject, snippet, body] = SENDERS[(index * 5 + folder.id) % SENDERS.length]!
    messages.push({
      id: nextId++, accountId: folder.accountId, folderId: folder.id, subject, fromName, fromAddress, date, snippet,
      seen: index > 6 ? index % 23 !== 0 : index % 3 !== 0, flagged: index % 17 === 4,
      hasAttachments: body === INVOICE, body
    })
  }

  const createAccount = (data: Pick<Account, 'email' | 'label' | 'provider' | 'color'> & Partial<Account>, inboxSize: number): Account => {
    const account: Account = {
      id: nextId++, signIn: 'password', status: 'idle', lastError: null, lastSyncAt: Date.now() - 4 * MINUTE,
      senderName: 'Ana Sample', sending: 'ready',
      smtp: data.signIn === 'microsoft' ? null : { host: `smtp.${data.email.split('@')[1]}`, port: 465, secure: true }, ...data
    }
    accounts.push(account)
    for (const [name, role] of FOLDER_SETS[data.provider] ?? FOLDER_SETS.other!) {
      const folder: Folder = { id: nextId++, accountId: account.id, path: name, name, role, unread: 0 }
      folders.push(folder)
      const size = role === 'inbox' ? inboxSize : role === 'trash' ? 0 : 12
      let date = Date.now() - account.id * 7 * MINUTE
      for (let index = 0; index < size; index++) {
        addMessage(folder, index, date)
        date -= (20 + ((index * 7919) % 600)) * MINUTE
      }
    }
    countUnread()
    return account
  }
  const countUnread = (): void => {
    folders = folders.map((folder) => ({
      ...folder, unread: messages.filter((message) => message.folderId === folder.id && !message.seen).length
    }))
  }
  const setAccount = (id: number, change: Partial<Account>): void => {
    accounts = accounts.map((account) => (account.id === id ? { ...account, ...change } : account))
    emit({ type: 'accounts-changed' })
  }

  if (mode !== 'empty') {
    createAccount({ email: 'ana.sample@gmail.com', label: 'Personal', provider: 'gmail', color: '#d9534a' }, 2400)
    createAccount({ email: 'hello@samplestudio.example', label: 'Studio', provider: 'hostinger', color: '#7a5bd0' }, 600)
    createAccount({
      email: 'ana@club.example.org', label: 'Sailing club', provider: 'generic', color: '#1d9a8a',
      sending: 'no-server', smtp: null, status: 'auth-error', lastError: 'AUTHENTICATIONFAILED', lastSyncAt: Date.now() - 3 * 24 * 60 * MINUTE
    }, 80)
    createAccount({
      email: 'ana.sample@outlook.com', label: 'Outlook', provider: 'outlook', signIn: 'microsoft', color: '#c98a1b',
      sending: 'sign-in-again', status: 'auth-error', lastError: 'Microsoft needs you to sign in again.', lastSyncAt: Date.now() - 26 * 60 * MINUTE
    }, 60)
  }

  const page = (found: MessageSummary[], limit: number, before?: MessageCursor): MessagePage => {
    const rest = found
      .sort((a, b) => b.date - a.date || b.id - a.id)
      .filter((message) => !before || message.date < before.date || (message.date === before.date && message.id < before.id))
    const shown = rest.slice(0, limit)
    const last = shown.at(-1)
    return { messages: shown, next: rest.length > limit && last ? { date: last.date, id: last.id } : null }
  }
  const announce = (accountIds: Iterable<number>): void => {
    countUnread()
    for (const accountId of new Set(accountIds)) {
      emit({ type: 'folders-changed', accountId })
      emit({ type: 'messages-changed', accountId })
    }
    emit({ type: 'activity-changed' })
  }
  const act = (
    messageIds: number[], action: MessageAction, actor: ActivityEntry['actor'], at = Date.now()
  ): { activityId: number | null; changed: number; failed: { messageId: number; error: string }[] } => {
    const failed: { messageId: number; error: string }[] = []
    const before: MockActivity['before'] = []
    const subjects: string[] = []
    for (const messageId of messageIds) {
      const message = messages.find((candidate) => candidate.id === messageId)
      if (!message || (refuses && messageId % 3 === 0)) {
        failed.push({ messageId, error: 'The mail server refused the change.' })
        continue
      }
      const { id, seen, flagged, folderId, accountId } = message
      const own = folders.filter((folder) => folder.accountId === accountId)
      const change: Partial<MessageSummary> =
        action.kind === 'mark-read' || action.kind === 'mark-unread' ? { seen: action.kind === 'mark-read' }
        : action.kind === 'star' || action.kind === 'unstar' ? { flagged: action.kind === 'star' }
        : action.kind === 'move' ? { folderId: action.folderId }
        : { folderId: (own.find((folder) => folder.role === action.kind) ?? own.find((folder) => folder.role === 'all') ?? own.at(-1))!.id }
      messages = messages.map((candidate) => (candidate.id === id ? { ...candidate, ...change } : candidate))
      before.push({ id, seen, flagged, folderId })
      if (subjects.length < 3) subjects.push(message.subject)
    }
    if (before.length === 0) return { activityId: null, changed: 0, failed }
    const entry: MockActivity = {
      id: nextId++, at, actor, action: action.kind, count: before.length, subjects, canUndo: true, undone: false, before,
      target: action.kind === 'move' ? (folders.find((folder) => folder.id === action.folderId)?.name ?? null) : null
    }
    activity = [entry, ...activity]
    return { activityId: entry.id, changed: before.length, failed }
  }
  const accountsOf = (messageIds: number[]): number[] =>
    messages.filter((message) => messageIds.includes(message.id)).map((message) => message.accountId)
  const setRun = (id: number, change: Partial<AgentRun>): void => {
    runs = runs.map((item) => (item.id === id ? { ...item, ...change } : item))
    emit({ type: 'agent-changed' })
  }

  if (mode !== 'empty') {
    const hour = 60 * MINUTE
    const inbox = folders.find((folder) => folder.role === 'inbox')!
    const receipts = folders.find((folder) => folder.name === 'Receipts')!
    const pick = (from: number, to: number): number[] =>
      messages.filter((message) => message.folderId === inbox.id).slice(from, to).map((message) => message.id)
    const agent = { kind: 'agent', label: 'Organize inbox' } as const
    act(pick(60, 61), { kind: 'trash' }, { kind: 'agent', label: 'Claude Code on my laptop' }, Date.now() - 27 * hour)
    activity[0]!.undone = true
    activity[0]!.canUndo = false
    act(pick(40, 46), { kind: 'archive' }, agent, Date.now() - 20 * hour)
    act(pick(30, 32), { kind: 'star' }, agent, Date.now() - 20 * hour)
    act(pick(50, 51), { kind: 'move', folderId: receipts.id }, agent, Date.now() - 20 * hour)
    act(pick(12, 15), { kind: 'mark-read' }, { kind: 'user' }, Date.now() - 38 * MINUTE)
    countUnread()
    connections = [
      { id: nextId++, label: 'Claude Code on my laptop', access: 'organize', createdAt: Date.now() - 40 * 24 * hour, lastUsedAt: Date.now() - 27 * hour },
      { id: nextId++, label: 'Weekly report', access: 'read', createdAt: Date.now() - 3 * 24 * hour, lastUsedAt: null }
    ]
    const past = (kind: AgentRunKind, prompt: string, age: number, took: number, change: Partial<AgentRun> = {}): AgentRun => ({
      id: nextId++, kind, prompt, status: 'done', startedAt: Date.now() - age, finishedAt: Date.now() - age + took * 1000,
      text: RUN_TEXT[kind], error: null, ...change
    })
    runs = [
      past('briefing', '', 2 * hour, 48),
      past('organize', '', 20 * hour, 134),
      past('ask', 'Which invoices are due this month?', 26 * hour, 31),
      past('briefing', '', 50 * hour, 12, { status: 'failed', text: null, error: 'Claude Code reached its usage limit. Try again later.' }),
      past('organize', '', 74 * hour, 9, { status: 'cancelled', text: null })
    ]
  }

  refuses = mode === 'refuse'

  const newDraft = (data: Partial<Draft> & Pick<Draft, 'accountId'>): Draft => ({
    id: nextId++, kind: 'new', to: '', cc: '', bcc: '', subject: '', text: '', attachments: [], updatedAt: Date.now(),
    status: 'editing', sendAt: null, error: null, ...data
  })
  if (mode !== 'empty') {
    drafts = [newDraft({
      accountId: accounts[1]!.id, to: 'Priya Raman <priya@studio.example.com>', subject: 'Dates for the spring workshop',
      text: 'Hi Priya,\n\nthese are the weekends that would work for us:\n', updatedAt: Date.now() - 95 * MINUTE
    })]
  }
  const setDraft = (id: number, change: Partial<Draft>): Result<Draft> => {
    drafts = drafts.map((draft) => (draft.id === id ? { ...draft, ...change } : draft))
    emit({ type: 'drafts-changed' })
    const draft = drafts.find((item) => item.id === id)
    return draft ? ok(draft) : fail('This draft does not exist any more.')
  }
  /** Why a draft cannot be changed now, or null. */
  const lockedDraft = (id: number): Result<never> | null => {
    const draft = drafts.find((item) => item.id === id)
    if (!draft) return fail('This draft does not exist any more.')
    return draft.status === 'queued' || draft.status === 'sending' ? fail('This mail is already being sent.') : null
  }
  const deliver = async (id: number): Promise<void> => {
    setDraft(id, { status: 'sending', sendAt: null })
    await wait(1200)
    const draft = drafts.find((item) => item.id === id)
    if (!draft) return
    const meets = (start: string): boolean => new RegExp(`(^|[\\s,;<])${start}[^\\s,;]*@`, 'i').test(`${draft.to},${draft.cc},${draft.bcc}`)
    if (meets('fail')) {
      setDraft(id, { status: 'editing', error: 'This mail was not sent. The mail server refused fail@example.org. Nobody got the mail. Check or remove this address.' })
    } else if (meets('unsure')) {
      setDraft(id, { status: 'unconfirmed', error: 'The connection was lost at the end, so Mamail does not know whether this mail was sent. Look in your Sent folder or ask the recipient before you send it again.' })
    } else {
      drafts = drafts.filter((item) => item.id !== id)
      const account = accounts.find((item) => item.id === draft.accountId)!
      const folder = folders.find((item) => item.accountId === draft.accountId && item.role === 'sent')
      const isCopied = !meets('nocopy')
      if (folder && isCopied) {
        messages.push({
          id: nextId++, accountId: account.id, folderId: folder.id, subject: draft.subject, fromName: account.senderName,
          fromAddress: account.email, date: Date.now(), snippet: draft.text.slice(0, 120), seen: true, flagged: false,
          hasAttachments: draft.attachments.length > 0, body: draft.text
        })
        emit({ type: 'messages-changed', accountId: account.id })
      }
      emit({
        type: 'mail-sent', draftId: id, accountId: account.id, subject: draft.subject,
        warning: isCopied ? null : 'The mail was sent, but no copy could be saved in the Sent folder.'
      })
      emit({ type: 'drafts-changed' })
    }
  }

  return {
    async discoverSettings(email) {
      await wait(700)
      const domain = email.split('@')[1]?.toLowerCase() ?? ''
      const base: DiscoveredSettings = { provider: 'generic', signIn: 'password', imap: null, smtp: null, supported: true, hint: null, helpUrl: null }
      if (domain === 'gmail.com') {
        return ok({
          ...base, provider: 'gmail',
          imap: { host: 'imap.gmail.com', port: 993, secure: true }, smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
          hint: 'Gmail needs an app password instead of your normal password. Turn on 2-Step Verification, then create one for Mamail.',
          helpUrl: 'https://support.google.com/accounts/answer/185833'
        })
      }
      if (/^(outlook|hotmail|live|msn)\./.test(domain)) {
        return ok({ ...base, provider: 'outlook', signIn: 'microsoft', supported: mode !== 'unset' })
      }
      if (domain.startsWith('unknown')) return ok(base)
      if (domain.startsWith('offline')) return fail('getaddrinfo ENOTFOUND')
      return ok({
        ...base, provider: 'hostinger',
        imap: { host: 'imap.hostinger.com', port: 993, secure: true }, smtp: { host: 'smtp.hostinger.com', port: 465, secure: true }
      })
    },
    async addAccount(input) {
      await wait(900)
      if (input.password === 'wrong') return fail('AUTHENTICATIONFAILED Invalid credentials')
      const account = createAccount({ email: input.email, label: input.label, provider: input.provider, color: '#2f7fd1' }, 40)
      emit({ type: 'accounts-changed' })
      return ok(account)
    },
    async signInWithMicrosoft(input) {
      if (!(await browserSignIn())) return ok({ status: 'cancelled' })
      if (input.email.startsWith('admin')) {
        return fail('Your organization has to approve Mamail before you can use it with this account. Ask your IT administrator to allow it, then sign in again.')
      }
      if (input.email.startsWith('noimap')) {
        return fail('The Microsoft sign-in worked, but the mailbox did not open. IMAP is probably turned off. On Outlook.com, open Settings > Mail > Forwarding and IMAP, turn on "Let devices and apps use IMAP", save, and try again.')
      }
      if (input.email.startsWith('alias') && !input.chooseAccount) {
        unconfirmed = input
        return ok({ status: 'different-address', signedInAs: 'ana.main@outlook.com', mailbox: 'ana.main@outlook.com' })
      }
      return addMicrosoft(input.email, input.label)
    },
    async confirmMicrosoftSignIn() {
      const input = unconfirmed
      unconfirmed = null
      await wait(900)
      return input ? addMicrosoft('ana.main@outlook.com', input.label) : fail('This sign-in is no longer open. Start again.')
    },
    async cancelMicrosoftSignIn() {
      stopSignIn?.()
      unconfirmed = null
      return ok(null)
    },
    async signInAgain({ accountId, chooseAccount }) {
      if (!(await browserSignIn())) return ok({ status: 'cancelled' })
      if (!chooseAccount) return ok({ status: 'wrong-account', signedInAs: 'someone.else@outlook.com' })
      setAccount(accountId, { status: 'idle', lastError: null, lastSyncAt: Date.now(), sending: 'ready' })
      return ok({ status: 'done', account: accounts.find((account) => account.id === accountId)! })
    },
    async updatePassword({ accountId, password }) {
      await wait(900)
      if (password === 'wrong') return fail('AUTHENTICATIONFAILED Invalid credentials')
      setAccount(accountId, { status: 'idle', lastError: null, lastSyncAt: Date.now() })
      return ok(accounts.find((account) => account.id === accountId)!)
    },
    async removeAccount(accountId) {
      await wait(300)
      accounts = accounts.filter((account) => account.id !== accountId)
      folders = folders.filter((folder) => folder.accountId !== accountId)
      messages = messages.filter((message) => message.accountId !== accountId)
      drafts = drafts.filter((draft) => draft.accountId !== accountId)
      emit({ type: 'accounts-changed' })
      return ok(null)
    },
    listAccounts: async () => ok(accounts),
    listFolders: async () => ok(folders),
    async listMessages({ view, limit, before }) {
      await wait(120)
      if (mode === 'broken') return fail('The local mail database could not be read.')
      const inboxes = new Set(folders.filter((folder) => folder.role === 'inbox').map((folder) => folder.id))
      const found = messages
        .filter((message) =>
          view.kind === 'folder'
            ? message.folderId === view.folderId
            : inboxes.has(message.folderId) &&
              (view.filter === 'all' || (view.filter === 'unread' ? !message.seen : message.flagged))
        )
      return ok(page(found, limit, before))
    },
    async searchMessages({ text, accountId, limit, before }) {
      await wait(180)
      if (mode === 'broken') return fail('The local mail database could not be read.')
      const words = text.toLowerCase().split(/\s+/).filter(Boolean)
      const hidden = new Set(folders.filter(({ role }) => role === 'trash' || role === 'junk').map((folder) => folder.id))
      const found = messages.filter((message) => {
        if (hidden.has(message.folderId) || (accountId !== undefined && message.accountId !== accountId)) return false
        const haystack = `${message.subject} ${message.fromName} ${message.fromAddress} ${message.snippet}`.toLowerCase()
        return words.every((word) => haystack.includes(word))
      })
      return ok(page(found, limit, before))
    },
    async applyAction({ messageIds, action }) {
      await wait(250)
      if (mode === 'broken') return fail('The mail server is not reachable.')
      const result = act(messageIds, action, { kind: 'user' })
      announce(accountsOf(messageIds))
      return ok(result)
    },
    async undoAction(activityId) {
      await wait(250)
      const entry = activity.find((candidate) => candidate.id === activityId)
      if (!entry?.canUndo) return fail('This change can no longer be undone.')
      const old = new Map(entry.before.map((item) => [item.id, item]))
      messages = messages.map((message) => ({ ...message, ...old.get(message.id) }))
      activity = activity.map((item) => (item === entry ? { ...item, undone: true, canUndo: false } : item))
      announce(accountsOf([...old.keys()]))
      return ok({ activityId: null, changed: old.size, failed: [] })
    },
    listActivity: async () => ok(activity.slice(0, 100).map(({ before: _before, ...entry }) => entry)),
    async listDrafts() {
      await wait(40)
      return ok([...drafts].sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id))
    },
    async createDraft(input) {
      await wait(80)
      let draft: Draft
      if (input.kind === 'new') draft = newDraft({ accountId: input.accountId })
      else {
        const message = messages.find((item) => item.id === input.messageId)
        if (!message) return fail('This message is no longer available.')
        const own = accounts.find((account) => account.id === message.accountId)!.email
        const text = message.body.startsWith('<')
          ? (new DOMParser().parseFromString(message.body.replace(/<script.*?<\/script>/gs, ''), 'text/html').body.textContent ?? '')
              .trim().replace(/\s*\n\s*/g, '\n')
          : message.body
        const from = message.fromName ? `${message.fromName} <${message.fromAddress}>` : message.fromAddress
        const date = new Date(message.date).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
        const subject = message.subject.replace(/^(re|fwd?):\s*/i, '')
        const isForward = input.kind === 'forward'
        draft = newDraft({
          accountId: message.accountId, kind: input.kind, to: isForward ? '' : from,
          cc: input.kind === 'reply-all' && message.id % 4 === 0 ? 'Leo Brandt <leo@example.org>' : '',
          subject: `${isForward ? 'Fwd' : 'Re'}: ${subject}`,
          text: isForward
            ? `\n\n---------- Forwarded message ----------\nFrom: ${from}\nDate: ${date}\nSubject: ${message.subject}\nTo: ${own}\n\n${text}`
            : `\n\nOn ${date}, ${from} wrote:\n${text.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n')}`,
          attachments: isForward && message.hasAttachments
            ? [{ id: nextId++, filename: 'invoice-88213.pdf', mimeType: 'application/pdf', size: 84_212 }] : []
        })
      }
      drafts = [draft, ...drafts]
      emit({ type: 'drafts-changed' })
      return ok(draft)
    },
    async saveDraft({ id, ...fields }) {
      await wait(120)
      if (mode === 'nosave') return fail('The disk is full.')
      return lockedDraft(id) ?? setDraft(id, { ...fields, updatedAt: Date.now(), status: 'editing', error: null })
    },
    async addDraftAttachment({ draftId, filename, mimeType, data }) {
      const size = Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
      await wait(400 + size / 4000)
      const locked = lockedDraft(draftId)
      if (locked) return locked
      const { attachments } = drafts.find((draft) => draft.id === draftId)!
      if (attachments.reduce((sum, item) => sum + item.size, size) > MAX_ATTACHMENT_BYTES) {
        return fail('The attachments are too large.')
      }
      return setDraft(draftId, { attachments: [...attachments, { id: nextId++, filename, mimeType, size }] })
    },
    async removeDraftAttachment({ draftId, attachmentId }) {
      await wait(120)
      const { attachments } = drafts.find((draft) => draft.id === draftId) ?? { attachments: [] }
      return lockedDraft(draftId) ?? setDraft(draftId, { attachments: attachments.filter((item) => item.id !== attachmentId) })
    },
    async discardDraft(draftId) {
      await wait(120)
      if (drafts.find((draft) => draft.id === draftId)?.status === 'sending') return fail('This mail is already being sent.')
      clearTimeout(sendTimers.get(draftId))
      drafts = drafts.filter((draft) => draft.id !== draftId)
      emit({ type: 'drafts-changed' })
      return ok(null)
    },
    async sendDraft(draftId) {
      await wait(150)
      const locked = lockedDraft(draftId)
      if (locked) return locked
      const draft = drafts.find((item) => item.id === draftId)!
      const bad = [draft.to, draft.cc, draft.bcc].join(',').replace(/"[^"]*"/g, '').split(/[,;]/).map((item) => item.trim())
        .find((item) => item && !/[^\s<>]+@[^\s<>]+\.[^\s<>]+/.test(item))
      if (bad) return fail(`“${bad}” is not an email address.`)
      if (accounts.find((account) => account.id === draft.accountId)?.sending !== 'ready') return fail('This account cannot send yet.')
      sendTimers.set(draftId, setTimeout(() => void deliver(draftId), SEND_DELAY))
      return setDraft(draftId, { status: 'queued', sendAt: Date.now() + SEND_DELAY, error: null })
    },
    async cancelSend(draftId) {
      await wait(80)
      if (drafts.find((draft) => draft.id === draftId)?.status !== 'queued') return fail('It is already on its way.')
      clearTimeout(sendTimers.get(draftId))
      return setDraft(draftId, { status: 'editing', sendAt: null })
    },
    async suggestRecipients(text) {
      await wait(60)
      const wanted = text.toLowerCase()
      return ok(PEOPLE.filter(({ name, address }) => `${name} ${address}`.toLowerCase().includes(wanted)).slice(0, 8))
    },
    async updateSending({ accountId, senderName, smtp }) {
      await wait(900)
      if (smtp?.host === 'wrong.example.com') return fail('getaddrinfo ENOTFOUND wrong.example.com')
      const account = accounts.find((item) => item.id === accountId)!
      setAccount(accountId, {
        senderName, smtp, ...(account.signIn === 'microsoft' ? {} : { sending: smtp ? 'ready' : 'no-server' })
      })
      return ok(accounts.find((item) => item.id === accountId)!)
    },
    listAgentConnections: async () => ok(connections),
    async createAgentConnection({ label, access }) {
      await wait(300)
      const connection: AgentConnection = { id: nextId++, label, access, createdAt: Date.now(), lastUsedAt: null }
      connections = [connection, ...connections]
      emit({ type: 'agent-changed' })
      return ok({ connection, token: 'mamail_EXAMPLE-token-from-the-mock-0123456789', url: 'http://127.0.0.1:8425/mcp' })
    },
    async revokeAgentConnection(connectionId) {
      await wait(200)
      connections = connections.filter((connection) => connection.id !== connectionId)
      emit({ type: 'agent-changed' })
      return ok(null)
    },
    async getAgentStatus() {
      await wait(200)
      return mode === 'noagent'
        ? ok({ installed: false, version: null, problem: 'Claude Code was not found on this computer.' })
        : ok({ installed: true, version: '2.1.4', problem: null })
    },
    async startAgentRun({ kind, prompt }) {
      await wait(200)
      if (runs.some((item) => item.status === 'running')) return fail('Another run is still going.')
      const started: AgentRun = {
        id: nextId++, kind, prompt, status: 'running', startedAt: Date.now(), finishedAt: null, text: null, error: null
      }
      runs = [started, ...runs]
      emit({ type: 'agent-changed' })
      runTimer = setTimeout(() => setRun(started.id, { status: 'done', finishedAt: Date.now(), text: RUN_TEXT[kind] }), 8000)
      return ok(started)
    },
    async cancelAgentRun(runId) {
      clearTimeout(runTimer)
      await wait(300)
      setRun(runId, { status: 'cancelled', finishedAt: Date.now() })
      return ok(null)
    },
    listAgentRuns: async () => ok(runs),
    async getMessage(messageId) {
      await wait(80)
      const message = messages.find((candidate) => candidate.id === messageId)
      if (!message || mode === 'broken') return fail('This message is no longer available.')
      const { body, ...summary } = message
      const isHtml = body.startsWith('<')
      const detail: MessageDetail = {
        ...summary,
        to: [{ name: 'Ana Sample', address: accounts.find((account) => account.id === message.accountId)?.email ?? '' }],
        cc: message.id % 4 === 0 ? [{ name: 'Leo Brandt', address: 'leo@example.org' }] : [],
        html: isHtml ? body : null,
        text: isHtml ? null : body,
        attachments: message.hasAttachments ? [{ filename: 'invoice-88213.pdf', mimeType: 'application/pdf', size: 84_212 }] : []
      }
      return ok(detail)
    },
    async syncNow(accountId) {
      const targets = accounts.filter((account) => account.status !== 'auth-error' && (accountId === undefined || account.id === accountId))
      for (const account of targets) setAccount(account.id, { status: 'syncing' })
      await wait(1200)
      for (const account of targets) {
        const inbox = folders.find((folder) => folder.accountId === account.id && folder.role === 'inbox')
        if (!inbox) continue
        addMessage(inbox, 0, Date.now())
        countUnread()
        setAccount(account.id, { status: 'idle', lastSyncAt: Date.now() })
        emit({ type: 'folders-changed', accountId: account.id })
        emit({ type: 'messages-changed', accountId: account.id })
      }
      return ok(null)
    },
    async openExternal(url) {
      console.info(`[${MOCK_MARKER}] openExternal`, url)
      return ok(null)
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}
