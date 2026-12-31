import { useEffect, useState, type ReactNode } from 'react'
import type { Account, Folder, FolderRole, MessageView } from '@shared/types'
import { formatAgo } from '../lib/format'
import { viewKey } from '../lib/messageList'
import { plainError } from '../lib/result'
import { Glyph, Spinner } from './Marks'
import { reconnectLabel } from './ReconnectDialog'
import { useWebClient } from './WebGate'
import { Wordmark } from './Wordmark'

interface SidebarProps {
  accounts: Account[]
  folders: Folder[]
  /** Null while something else than a mailbox is shown. */
  view: MessageView | null
  /** Drafts of Mamail itself, not the ones on the mail servers. */
  drafts: { count: number; needAttention: boolean; isOpen: boolean }
  onDrafts: () => void
  onSendingSettings: (account: Account) => void
  isAgentOpen: boolean
  isAgentRunning: boolean
  now: number
  onView: (view: MessageView) => void
  onAgent: () => void
  /** Closes the sidebar where it covers the messages. */
  onClose: () => void
  onAddAccount: () => void
  onSettings: () => void
  onReconnect: (account: Account) => void
  onRemoveAccount: (account: Account) => void
}

const ROLE_ORDER: FolderRole[] = ['inbox', 'drafts', 'sent', 'archive', 'all', 'junk', 'trash', 'other']

export function Sidebar({
  accounts, folders, view, drafts, isAgentOpen, isAgentRunning, now, onView, onDrafts, onAgent, onClose, onAddAccount, onSettings,
  onReconnect, onSendingSettings, onRemoveAccount
}: SidebarProps) {
  const inboxUnread = (accountId?: number): number =>
    folders
      .filter((folder) => folder.role === 'inbox' && (accountId === undefined || folder.accountId === accountId))
      .reduce((sum, folder) => sum + folder.unread, 0)

  const item = (target: MessageView, label: string, count = 0, mark?: string): ReactNode => (
    <li key={viewKey(target)}>
      <button
        type="button"
        className="nav-item"
        aria-current={view && viewKey(target) === viewKey(view) ? 'page' : undefined}
        onClick={() => onView(target)}
      >
        {mark && <Glyph>{mark}</Glyph>}
        <span className="nav-label">{label}</span>
        <Count value={count} />
      </button>
    </li>
  )

  return (
    <nav className="sidebar" aria-label="Mailboxes" tabIndex={-1}>
      <div className="brand">
        <Wordmark />
        <button type="button" className="icon-button menu-button" aria-label="Close mailboxes" onClick={onClose}>
          <Glyph>×</Glyph>
        </button>
      </div>
      <div className="sidebar-scroll">
        <ul>
          {item({ kind: 'unified', filter: 'all' }, 'All inboxes', inboxUnread(), '≡')}
          {item({ kind: 'unified', filter: 'unread' }, 'Unread', 0, '■')}
          {item({ kind: 'unified', filter: 'flagged' }, 'Starred', 0, '✱')}
          {(drafts.count > 0 || drafts.isOpen) && (
            <li>
              <button
                type="button" className="nav-item" aria-current={drafts.isOpen ? 'page' : undefined}
                title="Mail you started to write in Mamail" onClick={onDrafts}
              >
                <Glyph>¶</Glyph>
                <span className="nav-label">Drafts</span>
                {drafts.needAttention && (
                  <span className="attention"><Glyph>[!]</Glyph><span className="visually-hidden">Not everything was sent. </span></span>
                )}
                <Count value={drafts.count} what="drafts" />
              </button>
            </li>
          )}
          <li className="agent-item">
            <button type="button" className="nav-item" aria-current={isAgentOpen ? 'page' : undefined} onClick={onAgent}>
              <Glyph>›</Glyph>
              <span className="nav-label">Agent</span>
              {isAgentRunning && <><Spinner /><span className="visually-hidden">Running</span></>}
            </button>
          </li>
        </ul>
        <h2 className="sidebar-heading">Accounts</h2>
        <ul>
          {accounts.map((account) => (
            <AccountSection
              key={account.id}
              account={account}
              unread={inboxUnread(account.id)}
              now={now}
              onReconnect={() => onReconnect(account)}
              onSendingSettings={() => onSendingSettings(account)}
              onRemove={() => onRemoveAccount(account)}
            >
              {folders
                .filter((folder) => folder.accountId === account.id)
                .sort(
                  (a, b) =>
                    ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || a.name.localeCompare(b.name)
                )
                .map((folder) =>
                  item({ kind: 'folder', folderId: folder.id }, folder.name, folder.unread)
                )}
            </AccountSection>
          ))}
        </ul>
      </div>
      <button type="button" className="nav-item add-account" onClick={onSettings}>
        <Glyph>[=]</Glyph>
        <span className="nav-label">Settings</span>
      </button>
      <button type="button" className="nav-item add-account" onClick={onAddAccount}>
        <Glyph>[+]</Glyph>
        <span className="nav-label">Add account</span>
      </button>
      <LogOut />
    </nav>
  )
}

/** Only the web client has a login. */
function LogOut() {
  const client = useWebClient()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!error) return
    const timer = setTimeout(() => setError(null), 8000)
    return () => clearTimeout(timer)
  }, [error])
  if (!client) return null
  const logOut = async (): Promise<void> => {
    setBusy(true)
    const problem = await client.logOut()
    // On success this is gone already.
    setBusy(false)
    setError(problem)
  }
  return (
    <>
      {error && <p className="log-out-error" role="alert">{error}</p>}
      <button type="button" className="nav-item add-account log-out" disabled={busy} onClick={() => void logOut()}>
        <Glyph>[×]</Glyph>
        <span className="nav-label">Log out</span>
      </button>
    </>
  )
}

interface AccountSectionProps {
  account: Account
  unread: number
  now: number
  onReconnect: () => void
  onSendingSettings: () => void
  onRemove: () => void
  children: ReactNode
}

function AccountSection({ account, unread, now, onReconnect, onSendingSettings, onRemove, children }: AccountSectionProps) {
  const [open, setOpen] = useState(false)
  const failed = account.status === 'error' || account.status === 'auth-error'
  return (
    <li>
      <button
        type="button"
        className="nav-item account"
        aria-expanded={open}
        title={failed ? plainError(account.lastError) : account.email}
        onClick={() => setOpen(!open)}
      >
        <Glyph className="chevron">{open ? '▾' : '▸'}</Glyph>
        <span className="dot" style={{ background: account.color }} />
        <span className="nav-label">
          {account.label}
          <span className={`account-status${failed ? ' failed' : ''}`}>{statusText(account, now)}</span>
        </span>
        {account.status === 'syncing' && <Spinner />}
        {!open && <Count value={unread} />}
      </button>
      {open && (
        <ul className="folders">
          {children}
          {account.status === 'auth-error' && (
            <li>
              <button type="button" className="nav-item subtle" onClick={onReconnect}>
                <Glyph>→</Glyph>
                <span className="nav-label">{reconnectLabel(account)}.</span>
              </button>
            </li>
          )}
          <li>
            <button type="button" className="nav-item subtle" onClick={onSendingSettings}>
              <Glyph>→</Glyph>
              <span className="nav-label">{account.sending === 'ready' ? 'Sending settings…' : 'Set up sending…'}</span>
            </button>
          </li>
          <li>
            <button type="button" className="nav-item subtle" onClick={onRemove}>
              <Glyph>×</Glyph>
              <span className="nav-label">Remove account…</span>
            </button>
          </li>
        </ul>
      )}
    </li>
  )
}

function statusText(account: Account, now: number): string {
  switch (account.status) {
    case 'syncing': return 'Syncing…'
    case 'auth-error': return 'Sign-in failed'
    case 'error': return 'Could not sync'
    case 'idle': return account.lastSyncAt ? `Updated ${formatAgo(account.lastSyncAt, now)}` : 'Not synced yet'
  }
}

function Count({ value, what = 'unread' }: { value: number; what?: string }) {
  if (value <= 0) return null
  return (
    <span className="count">
      {value > 9999 ? '9999+' : value}
      <span className="visually-hidden"> {what}</span>
    </span>
  )
}
