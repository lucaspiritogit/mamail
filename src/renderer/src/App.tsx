import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Account, Draft, Folder, MessageAction, MessageSummary, MessageView } from '@shared/types'
import { useApi, useLoaded, useMessage, useNow } from './api'
import { ActionBar, possibleActions, ReplyBar, type QuickAction } from './components/ActionBar'
import { AddAccountDialog } from './components/AddAccountDialog'
import { AgentPage } from './components/agent/AgentPage'
import { Composer } from './components/Composer'
import { DiscardDraftDialog } from './components/DiscardDraftDialog'
import { DraftList } from './components/DraftList'
import { Glyph, Spinner } from './components/Marks'
import { MessageList, type SelectMode } from './components/MessageList'
import { MoveDialog } from './components/MoveDialog'
import { Nest } from './components/Nest'
import { ReadingPane } from './components/ReadingPane'
import { ReconnectDialog, reconnectLabel } from './components/ReconnectDialog'
import { RemoveAccountDialog } from './components/RemoveAccountDialog'
import { MailtoContext } from './components/SafeLink'
import { SearchField } from './components/SearchField'
import { SendingDialog } from './components/SendingDialog'
import { SettingsDialog } from './components/SettingsDialog'
import { ShortcutsDialog } from './components/ShortcutsDialog'
import { Sidebar } from './components/Sidebar'
import { SendingBar, UndoBar } from './components/UndoBar'
import { usePlace, useWebClient } from './components/WebGate'
import { Wordmark } from './components/Wordmark'
import { defaultSender, hasContent, hasOthers, needsAttention } from './lib/composeChecks'
import { parseMailto } from './lib/mailto'
import { applyFlags, MessageListController, type ListSource } from './lib/messageList'
import { AutoRead, concernsList, MailActions, nextAfter, type UndoOffer } from './lib/mailActions'
import { visiblePane } from './lib/panes'
import { plainError, settle } from './lib/result'
import { commandFor, type Command } from './lib/shortcuts'
import { useCompose } from './lib/useCompose'
import { useNarrowNavigation } from './lib/useNarrowNavigation'

const ALL_INBOXES: MessageView = { kind: 'unified', filter: 'all' }
const NO_FOLDERS: Folder[] = []
const NOTHING_CHECKED: ReadonlySet<number> = new Set()
const SEARCH_DELAY = 250
const SEARCH_NOTE = 'Message text is searched only for mail that was opened before.'

export function App() {
  const api = useApi()
  const now = useNow()
  const web = useWebClient()
  const place = usePlace()
  const accounts = useLoaded(api.listAccounts)
  const folders = useLoaded(api.listFolders)
  const runs = useLoaded(api.listAgentRuns)
  const [list] = useState(() => new MessageListController(api))
  const [actions] = useState(() => new MailActions(api, list))
  const [autoRead] = useState(() => new AutoRead())
  const listState = useSyncExternalStore(list.subscribe, list.getState)

  const [area, setArea] = useState<'mail' | 'agent'>('mail')
  const [menuOpen, setMenuOpen] = useState(false)
  const [view, setView] = useState<MessageView>(ALL_INBOXES)
  /** The list shows drafts instead of the view. */
  const [showDrafts, setShowDrafts] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [searchAccount, setSearchAccount] = useState<number | undefined>(undefined)
  /** Follows searchText once the typing pauses. Empty = no search. */
  const [searched, setSearched] = useState('')
  const [open, setOpen] = useState<MessageSummary | null>(null)
  const [checked, setChecked] = useState(NOTHING_CHECKED)
  const lastChecked = useRef<number | null>(null)
  const detail = useMessage(open?.id ?? null)

  const [undoOffer, setUndoOffer] = useState<UndoOffer | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [moving, setMoving] = useState<MessageSummary[] | null>(null)
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<Account | null>(null)
  const [reconnecting, setReconnecting] = useState<{ account: Account; toSend?: boolean } | null>(null)
  const [settingUp, setSettingUp] = useState<Account | null>(null)
  const [discarding, setDiscarding] = useState<Draft | null>(null)
  const [syncRequested, setSyncRequested] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [logOutError, setLogOutError] = useState<string | null>(null)
  const listElement = useRef<HTMLDivElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)

  const folderList = folders.value ?? NO_FOLDERS
  const foldersById = useMemo(() => new Map(folderList.map((folder) => [folder.id, folder])), [folderList])
  const folderNames = useMemo(() => new Map(folderList.map((folder) => [folder.id, folder.name])), [folderList])
  const accountsById = useMemo(
    () => new Map((accounts.value ?? []).map((account) => [account.id, account])),
    [accounts.value]
  )
  const isInDrafts = showDrafts && searched === ''
  const viewFolder = view.kind === 'folder' ? foldersById.get(view.folderId) : undefined

  // Writing. An open message waits behind the composer and comes back after it.
  const isNarrow = useRef(false)
  const compose = useCompose({
    onShow: () => {
      setArea('mail')
      setMenuOpen(false)
    },
    isPaneFree: () => area === 'mail' && !open && !isNarrow.current
  })
  const { whenFree } = compose
  const composing = compose.open
  const openAccountId = open?.accountId
  const startNew = (fill?: Parameters<typeof compose.start>[1], accountId?: number): void => {
    const known = accounts.value ?? []
    const account = known.find((item) => item.id === accountId && item.sending === 'ready') ?? defaultSender(known, isInDrafts ? undefined : viewFolder)
    if (account) void compose.start({ kind: 'new', accountId: account.id }, fill)
  }
  const writeTo = useRef<(url: string) => void>(() => {})
  useEffect(() => {
    writeTo.current = (url) => startNew(parseMailto(url), openAccountId)
  })
  const [openMailto] = useState(() => (url: string) => writeTo.current(url))

  // What the list shows
  useEffect(() => {
    const text = searchText.trim()
    if (!text) {
      setSearched('')
      return
    }
    const timer = setTimeout(() => setSearched(text), SEARCH_DELAY)
    return () => clearTimeout(timer)
  }, [searchText])
  const source = useMemo<ListSource>(() => {
    if (!searched) return view
    return { kind: 'search', text: searched, ...(searchAccount === undefined ? {} : { accountId: searchAccount }) }
  }, [view, searched, searchAccount])
  useEffect(() => {
    list.setView(source)
    setChecked(NOTHING_CHECKED)
    lastChecked.current = null
  }, [list, source])

  // The list knows the newest state of the open message, as long as it contains it.
  const { messages } = listState
  useEffect(() => {
    if (!open) return
    const row = messages.find((message) => message.id === open.id)
    if (row && row !== open) setOpen(row)
  }, [messages, open])

  // Events
  const listAccountId = searched ? searchAccount : viewFolder?.accountId
  const latest = useRef({ listAccountId, detail })
  useEffect(() => {
    latest.current = { listAccountId, detail }
  })
  const { reload: reloadAccounts } = accounts
  const { reload: reloadFolders } = folders
  const { reload: reloadRuns } = runs
  const { reload: reloadDrafts } = compose
  const reloadAll = useCallback(() => {
    reloadAccounts()
    reloadFolders()
    reloadDrafts()
    void list.refresh()
    if (latest.current.detail.status === 'error') latest.current.detail.retry()
  }, [reloadAccounts, reloadFolders, reloadDrafts, list])
  useEffect(
    () =>
      api.onEvent((event) => {
        if (event.type === 'accounts-changed') reloadAll()
        else if (event.type === 'folders-changed') reloadFolders()
        else if (event.type === 'agent-changed') reloadRuns()
        else if (concernsList(event, latest.current.listAccountId)) void list.refresh()
      }),
    [api, list, reloadAll, reloadFolders, reloadRuns]
  )

  // Leave a folder that no longer exists, for example after its account was removed.
  useEffect(() => {
    if (view.kind === 'folder' && folders.value && !viewFolder) setView(ALL_INBOXES)
  }, [view, folders.value, viewFolder])
  useEffect(() => {
    if (open && accounts.value && !accountsById.has(open.accountId)) setOpen(null)
    if (searchAccount !== undefined && accounts.value && !accountsById.has(searchAccount)) setSearchAccount(undefined)
  }, [open, searchAccount, accounts.value, accountsById])

  // Moving around
  const showList = useCallback((next: MessageView | 'drafts') => {
    whenFree(() => {
      setArea('mail')
      setMenuOpen(false)
      setShowDrafts(next === 'drafts')
      setChecked(NOTHING_CHECKED)
      if (next !== 'drafts') setView(next)
      setSearchText('')
      setSearched('')
      setOpen(null)
    })
  }, [whenFree])
  const showAgent = useCallback(() => {
    whenFree(() => {
      setArea('agent')
      setMenuOpen(false)
      setOpen(null)
    })
  }, [whenFree])
  const leaveSearch = (): void => {
    // Without results there is no list to go to, but the shortcuts should work again.
    if (listElement.current) listElement.current.focus()
    else searchInput.current?.blur()
  }
  const goBack = useCallback(() => {
    setMenuOpen(false)
    setArea('mail')
    whenFree(() => setOpen(null))
  }, [whenFree])
  const pane = visiblePane({ menuOpen, area, hasMessage: open !== null || composing !== null })
  const narrow = useNarrowNavigation(pane, goBack)
  useEffect(() => {
    isNarrow.current = narrow
  })

  // The composer took the focus, so it has to go somewhere when the composer is gone.
  const beforeCompose = useRef<Element | null>(null)
  const wasComposing = useRef(false)
  useEffect(() => {
    if (wasComposing.current && !composing && (document.activeElement ?? document.body) === document.body) {
      const before = beforeCompose.current
      const element = open ? document.querySelector<HTMLElement>('.reading')
        : before?.isConnected && before !== document.body ? (before as HTMLElement)
        : document.querySelector<HTMLElement>('.list-scroll[tabindex], .list-pane')
      element?.focus({ preventScroll: true })
    }
    wasComposing.current = composing !== null
  }, [composing, open])

  // Actions
  const checkedMessages = useMemo(() => messages.filter((message) => checked.has(message.id)), [messages, checked])
  // What is hidden behind the composer or the drafts must not change by accident.
  const visible = composing ? null : open
  const targets = isInDrafts ? [] : checkedMessages.length > 0 ? checkedMessages : visible ? [visible] : []

  const check = useCallback((message: MessageSummary, mode: SelectMode) => {
    const { messages: rows } = list.getState()
    const from = rows.findIndex((row) => row.id === lastChecked.current)
    const to = rows.findIndex((row) => row.id === message.id)
    setChecked((old) => {
      const next = new Set(old)
      if (mode === 'range' && from >= 0) {
        for (const row of rows.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(row.id)
      } else if (!next.delete(message.id)) next.add(message.id)
      return next
    })
    if (mode === 'toggle' || from < 0) lastChecked.current = message.id
  }, [list])

  const isSelectingByTouch = narrow && checkedMessages.length > 0
  const openMessage = useCallback((message: MessageSummary) => {
    if (isSelectingByTouch) return check(message, 'toggle')
    whenFree(() => {
      setOpen(message)
      setChecked(NOTHING_CHECKED)
      lastChecked.current = message.id
    })
  }, [isSelectingByTouch, check, whenFree])

  /** Whether the newest thing to undo is a mail that waits to be sent. */
  const sentLast = useRef(false)
  const run = useCallback(
    async (chosen: MessageSummary[], action: MessageAction, options: { target?: string; quiet?: boolean } = {}) => {
      const affected = chosen.filter((message) => applyFlags(message, action) !== message || isMove(action))
      if (affected.length === 0) return
      const ids = new Set(affected.map((message) => message.id))
      const isRead = action.kind === 'mark-read' || action.kind === 'mark-unread'
      const leaves = isMove(action)
      const before = affected.find((message) => message.id === open?.id)
      if (before) {
        if (isRead) autoRead.leaveAlone()
        setOpen(leaves ? nextAfter(list.getState().messages, before.id, ids) : applyFlags(before, action))
      }
      if (leaves) setChecked(NOTHING_CHECKED)
      if (!options.quiet) {
        sentLast.current = false
        setUndoOffer(null)
        setActionError(null)
      }
      const outcome = await actions.apply(affected, action, options.target)
      if (outcome.undo && !options.quiet) setUndoOffer(outcome.undo)
      if (!outcome.problem) return
      setActionError(outcome.problem)
      const failed = new Set(outcome.failed)
      // Leaves the ones that did not work selected, so that they are easy to find and to try again.
      if (chosen.length > 1) setChecked(failed)
      if (before && failed.has(before.id)) {
        setOpen((current) =>
          leaves
            ? current ?? before
            : current?.id === before.id ? { ...current, seen: before.seen, flagged: before.flagged } : current
        )
      }
    },
    [actions, autoRead, list, open]
  )

  const undo = useCallback(async (activityIds: readonly number[], kind: MessageAction['kind'] | null) => {
    if (kind === null || kind === 'mark-read' || kind === 'mark-unread') autoRead.leaveAlone()
    setUndoOffer(null)
    return actions.undo(activityIds)
  }, [actions, autoRead])
  const undoLast = async (): Promise<void> => {
    if (!undoOffer) return
    setActionError(null)
    const { activityIds, messageIds, action } = undoOffer
    // The open message may no longer be in the list that would tell about the change.
    const flip = ({ 'mark-read': 'mark-unread', 'mark-unread': 'mark-read', star: 'unstar', unstar: 'star' } as const)[action as 'star']
    const problem = await undo(activityIds, action)
    if (problem) setActionError(problem)
    else if (flip) {
      setOpen((current) => (current && messageIds.includes(current.id) ? applyFlags(current, { kind: flip }) : current))
    }
  }
  const undoActivity = useCallback((id: number) => undo([id], null), [undo])

  // Reading
  const readNow = useRef<(id: number) => void>(() => {})
  useEffect(() => {
    readNow.current = (id) => {
      if (open?.id === id && !open.seen) void run([open], { kind: 'mark-read' }, { quiet: true })
    }
  })
  const shownId = detail.status === 'ready' ? detail.message.id : null
  useEffect(() => autoRead.open(shownId, (id) => readNow.current(id)), [autoRead, shownId])
  useEffect(() => () => autoRead.close(), [autoRead])

  // Answering
  const canReplyAll = detail.status === 'ready' && open !== null && detail.message.id === open.id &&
    hasOthers(detail.message, [...accountsById.values()].map((account) => account.email))
  const write = (): void => {
    beforeCompose.current = document.activeElement
    startNew()
  }
  const reply = (kind: 'reply' | 'reply-all' | 'forward'): void => {
    if (visible) void compose.start({ kind, messageId: visible.id })
  }

  // Keys
  const act = (action: QuickAction): void => void run(targets, { kind: action })
  const obey = (command: Command): void => {
    if (command === 'help') return setShowShortcuts(true)
    if (command === 'search') {
      setArea('mail')
      setMenuOpen(false)
      // Where one pane is shown at a time, the field is hidden until the next frame.
      requestAnimationFrame(() => {
        searchInput.current?.focus()
        searchInput.current?.select()
      })
      if (narrow) whenFree(() => setOpen(null))
      return
    }
    if (command === 'compose') return composing ? undefined : write()
    if (area !== 'mail') return
    if (command === 'reply' || command === 'forward') return reply(command)
    if (command === 'reply-all') return reply(canReplyAll ? 'reply-all' : 'reply')
    if (command === 'undo') {
      const mail = compose.stoppable()
      return void (mail !== null && (sentLast.current || !undoOffer) ? compose.undoSend(mail) : undoLast())
    }
    if (command === 'clear') return setChecked(NOTHING_CHECKED)
    if (command === 'next' || command === 'previous') {
      const element = listElement.current
      if (!element) return
      element.focus()
      const key = command === 'next' ? 'j' : 'k'
      element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      return
    }
    if (command === 'select') {
      if (visible && messages.some((message) => message.id === visible.id)) check(visible, 'toggle')
      return
    }
    if (targets.length === 0) return
    const can = possibleActions(targets, foldersById)
    if (command === 'star') act(can.star)
    else if (command === 'unread') act(can.read)
    else if (command === 'move') {
      if (can.move) setMoving(targets)
    } else if (can[command]) act(command)
  }
  const obeyNow = useRef(obey)
  useEffect(() => {
    obeyNow.current = obey
  })
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const command = commandFor(event)
      if (!command) return
      // The list handles j and k itself when it has the focus.
      if ((command === 'next' || command === 'previous') && listElement.current?.contains(event.target as Node)) return
      if (command !== 'clear') event.preventDefault()
      obeyNow.current(command)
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
  const dismissUndo = useCallback(() => setUndoOffer(null), [])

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
          <p>Read mail from all your accounts in one inbox. Messages are stored on {place}.</p>
          <button type="button" className="button primary" onClick={() => setAdding(true)}>Add your first account</button>
          {web && (
            <button type="button" className="button" onClick={() => void web.logOut().then(setLogOutError)}>Log out</button>
          )}
          {logOutError && <p className="form-error" role="alert">{logOutError}</p>}
        </div>
        <Nest />
        {addDialog}
      </main>
    )
  }

  const shown = viewFolder ? accounts.value.filter((account) => account.id === viewFolder.accountId) : accounts.value
  const syncing = syncRequested || shown.some((account) => account.status === 'syncing')
  const firstSync = shown.some((account) => account.status === 'syncing' && account.lastSyncAt === null)
  const isSearching = searched !== ''
  const title = isSearching ? 'Search' : isInDrafts ? 'Drafts' : viewTitle(view, viewFolder)
  const problems = shown.filter((account) => account.status === 'auth-error' || account.status === 'error')
  const sentFolder = folderList.find((folder) => folder.accountId === composing?.editor.accountId && folder.role === 'sent')
  const unsent = compose.waiting.filter((draft) => needsAttention(draft) && draft.id !== composing?.editor.id)

  return (
    <MailtoContext value={openMailto}>
      <div className="layout" data-pane={pane}>
        <Sidebar
          accounts={accounts.value}
          folders={folderList}
          view={area === 'mail' && !isSearching && !isInDrafts ? view : null}
          drafts={{
            count: compose.waiting.length, needAttention: compose.waiting.some(needsAttention), isOpen: area === 'mail' && isInDrafts
          }}
          isAgentOpen={area === 'agent'}
          isAgentRunning={runs.value?.some((item) => item.status === 'running') ?? false}
          now={now}
          onView={showList}
          onDrafts={() => showList('drafts')}
          onSendingSettings={setSettingUp}
          onAgent={showAgent}
          onClose={() => setMenuOpen(false)}
          onAddAccount={() => setAdding(true)}
          onSettings={() => setShowSettings(true)}
          onReconnect={(account) => setReconnecting({ account })}
          onRemoveAccount={setRemoving}
        />
        {area === 'agent' && <AgentPage runs={runs} now={now} onMenu={() => setMenuOpen(true)} onUndo={undoActivity} />}
        {area === 'mail' && (
          <>
            <section className="list-pane" aria-label="Messages" tabIndex={-1}>
              <div className="list-top">
                <header className="list-header">
                  <button type="button" className="icon-button menu-button" aria-label="Show mailboxes" onClick={() => setMenuOpen(true)}>
                    <Glyph>≡</Glyph>
                  </button>
                  <div>
                    <h1>{title}</h1>
                    {isInDrafts
                      ? <p className="muted">Only on {place}</p>
                      : viewFolder && !isSearching && <p className="muted">{accountsById.get(viewFolder.accountId)?.label}</p>}
                  </div>
                  <button type="button" className="sync-button write-button" title="Write a mail (c)" onClick={write}>Write</button>
                  <button
                    type="button" className="sync-button" aria-label="Sync now" title="Sync now"
                    aria-busy={syncing} disabled={syncRequested} onClick={() => void sync()}
                  >
                    {syncing && <Spinner />}
                    Sync
                  </button>
                  {syncing && <span className="sync-progress" aria-hidden="true" />}
                </header>
                <SearchField inputRef={searchInput} value={searchText} onChange={setSearchText} onLeave={leaveSearch} />
                {checkedMessages.length > 0 && (
                  <div className="selection">
                    <div className="selection-count">
                      <strong role="status">{checkedMessages.length} selected</strong>
                      <button
                        type="button" className="action" title={`Select all ${messages.length} loaded messages`}
                        onClick={() => setChecked(new Set(messages.map(({ id }) => id)))}
                      >
                        All {messages.length}
                      </button>
                      <button type="button" className="action" title="Clear the selection (Esc)" onClick={() => setChecked(NOTHING_CHECKED)}>
                        Clear
                      </button>
                    </div>
                    <ActionBar
                      label="Selected messages" messages={checkedMessages} folders={foldersById}
                      onAction={(action) => void run(checkedMessages, { kind: action })} onMove={() => setMoving(checkedMessages)}
                    />
                  </div>
                )}
              </div>
              {isSearching && (
                <div className="search-scope">
                  <label>
                    <span className="visually-hidden">Search in</span>
                    <select
                      value={searchAccount ?? ''}
                      onChange={(event) => setSearchAccount(event.target.value ? Number(event.target.value) : undefined)}
                    >
                      <option value="">All accounts</option>
                      {accounts.value.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}
                    </select>
                  </label>
                  <p>{SEARCH_NOTE}</p>
                </div>
              )}
              <div className="problems" role="status">
                {web && !web.connected && (
                  <Problem text="The connection to your Mamail server is interrupted. Trying again…" />
                )}
                {actionError && <Problem text={actionError} onDismiss={() => setActionError(null)} />}
                {compose.error && <Problem text={`Drafts could not be loaded. ${plainError(compose.error)}`} />}
                {narrow && !isInDrafts && unsent.length > 0 && compose.news.length === 0 && (
                  <Problem
                    text={unsent.length === 1 ? 'One mail was not sent, or may not have been.' : `${unsent.length} mails were not sent, or may not have been.`}
                    action="Open drafts" onAction={() => showList('drafts')}
                  />
                )}
                {folders.error && <Problem text={`Folders could not be loaded. ${plainError(folders.error)}`} />}
                {syncError && <Problem text={syncError} onDismiss={() => setSyncError(null)} />}
                {problems.map((account) => (
                  <Problem
                    key={account.id}
                    action={account.status === 'auth-error' ? reconnectLabel(account) : undefined}
                    onAction={() => setReconnecting({ account })}
                    text={
                      account.status === 'auth-error'
                        ? `${account.label}: sign-in failed, so new mail is not arriving.${account.lastError ? ` ${plainError(account.lastError)}` : ''}`
                        : `${account.label}: ${plainError(account.lastError)}`
                    }
                  />
                ))}
              </div>
              {isInDrafts ? (
                <DraftList
                  drafts={compose.waiting} openId={composing?.editor.id ?? null} accounts={accountsById} now={now}
                  onOpen={(draft) => void compose.openDraft(draft.id)}
                  onDiscard={(draft) => (hasContent(draft) ? setDiscarding(draft) : void settle(api.discardDraft(draft.id)).then(reloadDrafts))}
                />
              ) : (
                <MessageList
                  state={listState}
                  selectedId={open?.id ?? null}
                  checked={checked}
                  accounts={accountsById}
                  now={now}
                  label={title}
                  emptyText={
                    isSearching ? `Nothing found for “${searched}”` : firstSync ? 'Downloading your mail for the first time…' : emptyText(view)
                  }
                  emptyHint={isSearching ? 'Check the spelling or try fewer words. Trash and spam are not searched.' : undefined}
                  folderNames={isSearching ? folderNames : undefined}
                  listRef={listElement}
                  onSelect={openMessage}
                  onCheck={check}
                  onLoadMore={list.loadMore}
                  onRetry={list.retry}
                />
              )}
            </section>
            {composing ? (
              <Composer
                key={composing.editor.id}
                editor={composing.editor}
                accounts={accounts.value}
                focus={composing.focus}
                onClose={() => void compose.leave()}
                onSent={(draft) => {
                  sentLast.current = true
                  compose.sent(draft)
                }}
                onDiscarded={compose.drop}
                onAbandon={compose.drop}
                onSettings={setSettingUp}
                onSignInAgain={(account) => setReconnecting({ account, toSend: true })}
                onShowSent={sentFolder && (() => showList({ kind: 'folder', folderId: sentFolder.id }))}
              />
            ) : (
              <ReadingPane
                detail={detail}
                accounts={accountsById}
                // A folder that is not known yet could be the spam folder.
                isSpam={({ folderId }) => (foldersById.get(folderId)?.role ?? 'junk') === 'junk'}
                onShowShortcuts={() => setShowShortcuts(true)}
                toolbar={open && (
                  <div className="toolbar">
                    <button type="button" className="action back-button" aria-label="Back to the list" onClick={() => setOpen(null)}>
                      <Glyph>‹</Glyph>
                    </button>
                    <ReplyBar canReplyAll={canReplyAll} onReply={reply} />
                    <ActionBar
                      label="Open message" messages={[open]} folders={foldersById}
                      onAction={(action) => void run([open], { kind: action })} onMove={() => setMoving([open])}
                    />
                  </div>
                )}
              />
            )}
          </>
        )}
        <div className="undo-place" role="status">
          {undoOffer && (
            <UndoBar
              key={undoOffer.activityIds.join()} text={undoOffer.text} title="Undo (z)"
              onAction={() => void undoLast()} onDismiss={dismissUndo}
            />
          )}
          {compose.news.map(({ key, text, draftId, sticky }) => (
            <NewsBar
              key={`news${key}`} id={key} text={text} sticky={sticky} onDismiss={compose.dismiss}
              onOpen={draftId === null ? undefined : () => void compose.openDraft(draftId)}
            />
          ))}
          {compose.sending.map((draft) => (
            <SendingBar key={`mail${draft.id}`} draft={draft} onUndo={() => void compose.undoSend(draft.id)} />
          ))}
        </div>
        {addDialog}
        {showSettings && <SettingsDialog onClose={() => setShowSettings(false)} />}
        {showShortcuts && <ShortcutsDialog onClose={() => setShowShortcuts(false)} />}
        {moving && (
          <MoveDialog
            messages={moving}
            folders={folderList}
            onClose={() => setMoving(null)}
            onMove={(folder) => {
              setMoving(null)
              void run(moving, { kind: 'move', folderId: folder.id }, { target: folder.name })
            }}
          />
        )}
        {reconnecting && (
          <ReconnectDialog
            {...reconnecting}
            onClose={() => setReconnecting(null)}
            onDone={() => {
              setReconnecting(null)
              reloadAll()
            }}
          />
        )}
        {settingUp && (
          <SendingDialog
            account={settingUp}
            onClose={() => setSettingUp(null)}
            onSaved={() => {
              setSettingUp(null)
              reloadAccounts()
            }}
            onSignInAgain={() => {
              setSettingUp(null)
              setReconnecting({ account: settingUp, toSend: true })
            }}
          />
        )}
        {discarding && (
          <DiscardDraftDialog
            draft={discarding}
            onClose={() => setDiscarding(null)}
            onDiscarded={() => {
              setDiscarding(null)
              reloadDrafts()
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
    </MailtoContext>
  )
}

interface NewsBarProps {
  id: number
  text: string
  sticky: boolean
  onDismiss: (id: number) => void
  onOpen: (() => void) | undefined
}

/** Keeps the callback the same, so that the bar's own timer is not started again and again. */
function NewsBar({ id, text, sticky, onDismiss, onOpen }: NewsBarProps) {
  const dismiss = useCallback(() => onDismiss(id), [id, onDismiss])
  return <UndoBar text={text} sticky={sticky} action="Open draft" onAction={onOpen} onDismiss={dismiss} />
}

/** These take a message to another folder. */
const isMove = ({ kind }: MessageAction): boolean => kind === 'archive' || kind === 'trash' || kind === 'move'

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
