/**
 * In-memory MamailApi for working on the interface without the mail engine. main.tsx only imports
 * it in development. Open the page with ?mock=empty for first run or ?mock=broken for failing calls.
 * ?mock=unset hides Microsoft sign-in. Microsoft addresses starting with alias, admin or noimap show
 * those cases, and every other one signs in after a few seconds.
 */
import type {
  Account, DiscoveredSettings, Folder, FolderRole, MailEvent, MessageDetail, MessageSummary, MicrosoftSignInInput,
  MicrosoftSignInResult, MamailApi, Result
} from '@shared/types'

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

const FOLDER_SETS: Record<string, [string, FolderRole][]> = {
  gmail: [['Inbox', 'inbox'], ['Sent Mail', 'sent'], ['Drafts', 'drafts'], ['All Mail', 'all'], ['Spam', 'junk'], ['Bin', 'trash'], ['Receipts', 'other']],
  other: [['Inbox', 'inbox'], ['Sent', 'sent'], ['Drafts', 'drafts'], ['Junk', 'junk'], ['Trash', 'trash']]
}

export function createMockApi(mode: string | null = null): MamailApi {
  const listeners = new Set<(event: MailEvent) => void>()
  const emit = (event: MailEvent): void => listeners.forEach((listener) => listener(event))
  let accounts: Account[] = []
  let folders: Folder[] = []
  let messages: (MessageSummary & { body: string })[] = []
  let nextId = 1
  let stopSignIn: (() => void) | null = null
  let unconfirmed: MicrosoftSignInInput | null = null

  /** Stands in for the browser. Resolves with false when cancelled. */
  const browserSignIn = (): Promise<boolean> => {
    stopSignIn?.()
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(true), 3000)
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
      id: nextId++, signIn: 'password', status: 'idle', lastError: null, lastSyncAt: Date.now() - 4 * MINUTE, ...data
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
      status: 'auth-error', lastError: 'AUTHENTICATIONFAILED', lastSyncAt: Date.now() - 3 * 24 * 60 * MINUTE
    }, 80)
    createAccount({
      email: 'ana.sample@outlook.com', label: 'Outlook', provider: 'outlook', signIn: 'microsoft', color: '#c98a1b',
      status: 'auth-error', lastError: 'Microsoft needs you to sign in again.', lastSyncAt: Date.now() - 26 * 60 * MINUTE
    }, 60)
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
      setAccount(accountId, { status: 'idle', lastError: null, lastSyncAt: Date.now() })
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
        .sort((a, b) => b.date - a.date || b.id - a.id)
        .filter((message) => !before || message.date < before.date || (message.date === before.date && message.id < before.id))
      const page = found.slice(0, limit)
      const last = page.at(-1)
      return ok({ messages: page, next: found.length > limit && last ? { date: last.date, id: last.id } : null })
    },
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
