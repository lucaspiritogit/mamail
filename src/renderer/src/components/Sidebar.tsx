import { useState, type ReactNode } from 'react'
import type { Account, Folder, FolderRole, MessageView } from '@shared/types'
import { formatAgo } from '../lib/format'
import { viewKey } from '../lib/messageList'
import { plainError } from '../lib/result'
import { Glyph, Spinner } from './Marks'
import { reconnectLabel } from './ReconnectDialog'
import { Wordmark } from './Wordmark'

interface SidebarProps {
  accounts: Account[]
  folders: Folder[]
  view: MessageView
  now: number
  onView: (view: MessageView) => void
  onAddAccount: () => void
  onReconnect: (account: Account) => void
  onRemoveAccount: (account: Account) => void
}

const ROLE_ORDER: FolderRole[] = ['inbox', 'drafts', 'sent', 'archive', 'all', 'junk', 'trash', 'other']

export function Sidebar({
  accounts, folders, view, now, onView, onAddAccount, onReconnect, onRemoveAccount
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
        aria-current={viewKey(target) === viewKey(view) ? 'page' : undefined}
        onClick={() => onView(target)}
      >
        {mark && <Glyph>{mark}</Glyph>}
        <span className="nav-label">{label}</span>
        <Count value={count} />
      </button>
    </li>
  )

  return (
    <nav className="sidebar" aria-label="Mailboxes">
      <div className="brand"><Wordmark /></div>
      <div className="sidebar-scroll">
        <ul>
          {item({ kind: 'unified', filter: 'all' }, 'All inboxes', inboxUnread(), '≡')}
          {item({ kind: 'unified', filter: 'unread' }, 'Unread', 0, '■')}
          {item({ kind: 'unified', filter: 'flagged' }, 'Starred', 0, '✱')}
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
      <button type="button" className="nav-item add-account" onClick={onAddAccount}>
        <Glyph>[+]</Glyph>
        <span className="nav-label">Add account</span>
      </button>
    </nav>
  )
}

interface AccountSectionProps {
  account: Account
  unread: number
  now: number
  onReconnect: () => void
  onRemove: () => void
  children: ReactNode
}

function AccountSection({ account, unread, now, onReconnect, onRemove, children }: AccountSectionProps) {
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

function Count({ value }: { value: number }) {
  if (value <= 0) return null
  return (
    <span className="count">
      {value > 9999 ? '9999+' : value}
      <span className="visually-hidden"> unread</span>
    </span>
  )
}
