import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Account, Folder, MessageSummary, MessageView } from '@shared/types'
import { useApi, useLoaded, useMessage, useNow } from './api'
import { AddAccountDialog } from './components/AddAccountDialog'
import { Glyph, Spinner } from './components/Marks'
import { MessageList } from './components/MessageList'
import { Nest } from './components/Nest'
import { ReadingPane } from './components/ReadingPane'
import { ReconnectDialog, reconnectLabel } from './components/ReconnectDialog'
import { RemoveAccountDialog } from './components/RemoveAccountDialog'
import { Sidebar } from './components/Sidebar'
import { Wordmark } from './components/Wordmark'
import { MessageListController } from './lib/messageList'
import { plainError, settle } from './lib/result'

const ALL_INBOXES: MessageView = { kind: 'unified', filter: 'all' }
const NO_FOLDERS: Folder[] = []

export function App() {
  const api = useApi()
  const now = useNow()
  const accounts = useLoaded(api.listAccounts)
  const folders = useLoaded(api.listFolders)
  const [list] = useState(() => new MessageListController(api))
  const listState = useSyncExternalStore(list.subscribe, list.getState)
  const [view, setView] = useState<MessageView>(ALL_INBOXES)
  const [selected, setSelected] = useState<MessageSummary | null>(null)
  const detail = useMessage(selected?.id ?? null)
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<Account | null>(null)
  const [reconnecting, setReconnecting] = useState<Account | null>(null)
  const [syncRequested, setSyncRequested] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)
  const listElement = useRef<HTMLDivElement>(null)

  const folderList = folders.value ?? NO_FOLDERS
  const accountsById = useMemo(
    () => new Map((accounts.value ?? []).map((account) => [account.id, account])),
    [accounts.value]
  )
  const viewFolder = view.kind === 'folder' ? folderList.find((folder) => folder.id === view.folderId) : undefined

  useEffect(() => list.setView(view), [list, view])

  const viewAccountId = useRef<number | undefined>(undefined)
  useEffect(() => {
    viewAccountId.current = viewFolder?.accountId
  }, [viewFolder])

  const { reload: reloadAccounts } = accounts
  const { reload: reloadFolders } = folders
  const reloadAll = useCallback(() => {
    reloadAccounts()
    reloadFolders()
    void list.refresh()
  }, [reloadAccounts, reloadFolders, list])

  useEffect(
    () =>
      api.onEvent((event) => {
        if (event.type === 'accounts-changed') reloadAll()
        else if (event.type === 'folders-changed') reloadFolders()
        else if (viewAccountId.current === undefined || viewAccountId.current === event.accountId) void list.refresh()
      }),
    [api, list, reloadAll, reloadFolders]
  )

  // Leave a folder that no longer exists, for example after its account was removed.
  useEffect(() => {
    if (view.kind === 'folder' && folders.value && !viewFolder) setView(ALL_INBOXES)
  }, [view, folders.value, viewFolder])
  useEffect(() => {
    if (selected && accounts.value && !accountsById.has(selected.accountId)) setSelected(null)
  }, [selected, accounts.value, accountsById])

  const changeView = useCallback((next: MessageView) => {
    setView(next)
    setSelected(null)
  }, [])

  // j and k work everywhere except while typing or in a dialog; the list handles all its own keys.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.key !== 'j' && event.key !== 'k') || event.defaultPrevented) return
      if (event.ctrlKey || event.altKey || event.metaKey) return
      const target = event.target as Element
      const element = listElement.current
      if (!element || element.contains(target) || target.closest?.('input, select, textarea, dialog')) return
      element.focus()
      element.dispatchEvent(new KeyboardEvent('keydown', { key: event.key, bubbles: true, cancelable: true }))
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  const sync = async (): Promise<void> => {
    setSyncRequested(true)
    setSyncError(null)
    const result = await settle(api.syncNow(viewFolder?.accountId))
    setSyncRequested(false)
    if (!result.ok) setSyncError(plainError(result.error))
  }

  const addDialog = adding && (
    <AddAccountDialog
      onClose={() => setAdding(false)}
      onAdded={() => {
        setAdding(false)
        reloadAll()
      }}
    />
  )

  if (!accounts.value) {
    return accounts.error ? (
      <div className="screen" role="alert">
        <h1>Your accounts could not be loaded</h1>
        <p>{plainError(accounts.error)}</p>
        <button type="button" className="button primary" onClick={reloadAll}>Try again</button>
      </div>
    ) : (
      <div className="screen" role="status">
        <Spinner className="delayed" />
        <span className="visually-hidden">Loading</span>
      </div>
    )
  }

  if (accounts.value.length === 0) {
    return (
      <main className="welcome">
        <div className="welcome-text">
          <Wordmark large />
          <h1>Welcome to Mamail</h1>
          <p>Read mail from all your accounts in one inbox. Messages are stored on this computer.</p>
          <button type="button" className="button primary" onClick={() => setAdding(true)}>Add your first account</button>
        </div>
        <Nest />
        {addDialog}
      </main>
    )
  }

  const shown = viewFolder ? accounts.value.filter((account) => account.id === viewFolder.accountId) : accounts.value
  const syncing = syncRequested || shown.some((account) => account.status === 'syncing')
  const firstSync = shown.some((account) => account.status === 'syncing' && account.lastSyncAt === null)
  const title = viewTitle(view, viewFolder)
  const problems = shown.filter((account) => account.status === 'auth-error' || account.status === 'error')

  return (
    <div className="layout">
      <Sidebar
        accounts={accounts.value}
        folders={folderList}
        view={view}
        now={now}
        onView={changeView}
        onAddAccount={() => setAdding(true)}
        onReconnect={setReconnecting}
        onRemoveAccount={setRemoving}
      />
      <section className="list-pane" aria-label="Messages">
        <header className="list-header">
          <div>
            <h1>{title}</h1>
            {viewFolder && <p className="muted">{accountsById.get(viewFolder.accountId)?.label}</p>}
          </div>
          <button
            type="button" className="sync-button" aria-label="Sync now" title="Sync now"
            aria-busy={syncing} disabled={syncRequested} onClick={() => void sync()}
          >
            {syncing && <Spinner />}
            Sync
          </button>
          {syncing && <span className="sync-progress" aria-hidden="true" />}
        </header>
        <div className="problems" role="status">
          {folders.error && <Problem text={`Folders could not be loaded. ${plainError(folders.error)}`} />}
          {syncError && <Problem text={syncError} onDismiss={() => setSyncError(null)} />}
          {problems.map((account) => (
            <Problem
              key={account.id}
              action={account.status === 'auth-error' ? reconnectLabel(account) : undefined}
              onAction={() => setReconnecting(account)}
              text={
                account.status === 'auth-error'
                  ? `${account.label}: sign-in failed, so new mail is not arriving.${account.lastError ? ` ${plainError(account.lastError)}` : ''}`
                  : `${account.label}: ${plainError(account.lastError)}`
              }
            />
          ))}
        </div>
        <MessageList
          state={listState}
          selectedId={selected?.id ?? null}
          accounts={accountsById}
          now={now}
          label={title}
          emptyText={firstSync ? 'Downloading your mail for the first time…' : emptyText(view)}
          listRef={listElement}
          onSelect={setSelected}
          onLoadMore={list.loadMore}
          onRetry={list.retry}
        />
      </section>
      <ReadingPane detail={detail} accounts={accountsById} />
      {addDialog}
      {reconnecting && (
        <ReconnectDialog
          account={reconnecting}
          onClose={() => setReconnecting(null)}
          onDone={() => {
            setReconnecting(null)
            reloadAll()
          }}
        />
      )}
      {removing && (
        <RemoveAccountDialog
          account={removing}
          onClose={() => setRemoving(null)}
          onRemoved={() => {
            setRemoving(null)
            reloadAll()
          }}
        />
      )}
    </div>
  )
}

interface ProblemProps {
  text: string
  /** Label of a button that fixes the problem. */
  action?: string | undefined
  onAction?: () => void
  onDismiss?: () => void
}

function Problem({ text, action, onAction, onDismiss }: ProblemProps) {
  return (
    <div className="problem">
      <Glyph>[!]</Glyph>
      <span>{text}</span>
      {action && <button type="button" className="button small" onClick={onAction}>{action}</button>}
      {onDismiss && (
        <button type="button" className="icon-button" aria-label="Dismiss" onClick={onDismiss}><Glyph>×</Glyph></button>
      )}
    </div>
  )
}

function viewTitle(view: MessageView, folder: Folder | undefined): string {
  if (view.kind === 'folder') return folder?.name ?? 'Folder'
  return { all: 'All inboxes', unread: 'Unread', flagged: 'Starred' }[view.filter]
}

function emptyText(view: MessageView): string {
  if (view.kind === 'folder') return 'This folder is empty'
  return { all: 'No messages yet', unread: 'You are all caught up', flagged: 'No starred messages' }[view.filter]
}
