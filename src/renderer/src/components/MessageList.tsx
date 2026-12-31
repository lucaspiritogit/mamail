import { memo, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type Ref } from 'react'
import type { Account, MessageSummary } from '@shared/types'
import { cleanText, formatListDate, senderName } from '../lib/format'
import type { MessageListState } from '../lib/messageList'
import { plainError } from '../lib/result'
import { ClipIcon, EnvelopeArt, Glyph, Spinner } from './Marks'

/** Must match the .row height in styles.css. */
export const ROW_HEIGHT = 84
const OVERSCAN = 6

/** How a row joins the selection: on its own, or with everything since the last one. */
export type SelectMode = 'toggle' | 'range'

interface MessageListProps {
  state: MessageListState
  /** The open message. */
  selectedId: number | null
  /** The messages selected for an action. */
  checked: ReadonlySet<number>
  accounts: Map<number, Account>
  now: number
  label: string
  emptyText: string
  emptyHint?: string | undefined
  /** Folder names by id, shown when the rows come from many folders. */
  folderNames?: Map<number, string> | undefined
  listRef: Ref<HTMLDivElement>
  onSelect: (message: MessageSummary) => void
  onCheck: (message: MessageSummary, mode: SelectMode) => void
  onLoadMore: () => void
  onRetry: () => void
}

export function MessageList(props: MessageListProps) {
  const { state, emptyText, emptyHint, onRetry } = props
  // With every loaded row gone but more to come, the next ones are already on their way.
  if (state.status === 'loading' || (state.messages.length === 0 && state.next && !state.moreError)) {
    return (
      <div className="list-scroll" role="status">
        <span className="visually-hidden">Loading messages</span>
        {Array.from({ length: 8 }, (_, index) => (
          <div key={index} className="row skeleton" aria-hidden="true"><i /><i /><i /></div>
        ))}
      </div>
    )
  }
  if (state.status === 'error') {
    return (
      <div className="empty" role="alert">
        <h2>Messages could not be loaded</h2>
        <p>{plainError(state.error)}</p>
        <button type="button" className="button" onClick={onRetry}>Try again</button>
      </div>
    )
  }
  if (state.messages.length === 0) {
    return (
      <div className="empty">
        <EnvelopeArt />
        <p>{emptyText}</p>
        {emptyHint && <p className="empty-hint">{emptyHint}</p>}
      </div>
    )
  }
  return <Rows key={state.viewKey} {...props} />
}

function Rows({
  state, selectedId, checked, accounts, now, label, folderNames, listRef, onSelect, onCheck, onLoadMore
}: MessageListProps) {
  const { messages, next, loadingMore, moreError } = state
  const scroller = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [height, setHeight] = useState(800)
  const anchor = useRef<{ id: number; offset: number } | null>(null)
  const lastIndex = useRef(-1)

  useLayoutEffect(() => {
    const element = scroller.current!
    const measure = (): void => setHeight(element.clientHeight || 800)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // When messages arrive above the visible part, keep the same rows in view.
  useLayoutEffect(() => {
    const element = scroller.current!
    if (!anchor.current) return
    const index = messages.findIndex((message) => message.id === anchor.current!.id)
    if (index < 0) return
    const top = index * ROW_HEIGHT + anchor.current.offset
    if (Math.abs(top - element.scrollTop) >= 1) {
      element.scrollTop = top
      setScrollTop(element.scrollTop)
    }
  }, [messages])

  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
  const last = Math.min(messages.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN)

  const nearEnd = last >= messages.length - 10
  useEffect(() => {
    if (nearEnd && next && !loadingMore && !moreError) onLoadMore()
  }, [nearEnd, next, loadingMore, moreError, onLoadMore])

  const onScroll = (): void => {
    const top = scroller.current!.scrollTop
    const message = messages[Math.floor(top / ROW_HEIGHT)]
    // At the very top there is no anchor, so new mail slides into view.
    anchor.current = top > 0 && message ? { id: message.id, offset: top % ROW_HEIGHT } : null
    setScrollTop(top)
  }

  const selectedIndex = messages.findIndex((message) => message.id === selectedId)
  useLayoutEffect(() => {
    if (selectedIndex >= 0) lastIndex.current = selectedIndex
  }, [selectedIndex])

  const moveTo = (target: number): void => {
    const index = Math.max(0, Math.min(messages.length - 1, target))
    const element = scroller.current!
    const top = index * ROW_HEIGHT
    const viewport = element.clientHeight || height
    if (top < element.scrollTop) element.scrollTop = top
    else if (top + ROW_HEIGHT > element.scrollTop + viewport) element.scrollTop = top + ROW_HEIGHT - viewport
    onSelect(messages[index]!)
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.ctrlKey || event.altKey || event.metaKey) return
    // If the open message left this view, the row that took its place is the next one.
    const isGone = selectedIndex < 0 && lastIndex.current >= 0
    const isDown = ['ArrowDown', 'j', 'PageDown'].includes(event.key)
    const current = isGone ? lastIndex.current - (isDown ? 1 : 0) : selectedIndex
    const page = Math.max(1, Math.floor(height / ROW_HEIGHT) - 1)
    const target = {
      ArrowDown: current + 1, j: current + 1, ArrowUp: current - 1, k: current - 1,
      PageDown: current + page, PageUp: current - page, Home: 0, End: messages.length - 1
    }[event.key]
    if (target === undefined) return
    event.preventDefault()
    moveTo(target)
  }

  const isVisible = selectedIndex >= first && selectedIndex < last
  return (
    <div
      className={`list-scroll${checked.size > 0 ? ' selecting' : ''}`}
      ref={(element) => {
        scroller.current = element
        if (typeof listRef === 'function') listRef(element)
        else if (listRef) listRef.current = element
      }}
      role="listbox"
      tabIndex={0}
      aria-label={label}
      aria-multiselectable="true"
      aria-activedescendant={isVisible ? `message-${selectedId}` : undefined}
      onScroll={onScroll}
      onKeyDown={onKeyDown}
    >
      <div className="list-canvas" role="presentation" style={{ height: messages.length * ROW_HEIGHT }}>
        {messages.slice(first, last).map((message, offset) => (
          <Row
            key={message.id}
            message={message}
            index={first + offset}
            total={next ? -1 : messages.length}
            selected={message.id === selectedId}
            checked={checked.has(message.id)}
            folder={folderNames?.get(message.folderId)}
            account={accounts.get(message.accountId)}
            date={formatListDate(message.date, now)}
            onSelect={onSelect}
            onCheck={onCheck}
          />
        ))}
      </div>
      {loadingMore && <div className="list-foot" role="presentation"><Spinner /></div>}
      {moreError && (
        <div className="list-foot" role="presentation">
          <span>Older messages could not be loaded.</span>
          <button type="button" className="button small" onClick={onLoadMore}>Try again</button>
        </div>
      )}
    </div>
  )
}

interface RowProps {
  message: MessageSummary
  index: number
  total: number
  selected: boolean
  checked: boolean
  account: Account | undefined
  folder: string | undefined
  date: string
  onSelect: (message: MessageSummary) => void
  onCheck: (message: MessageSummary, mode: SelectMode) => void
}

const Row = memo(function Row({
  message, index, total, selected, checked, account, folder, date, onSelect, onCheck
}: RowProps) {
  const onClick = (event: MouseEvent): void => {
    if (event.shiftKey) onCheck(message, 'range')
    else if (event.ctrlKey || event.metaKey) onCheck(message, 'toggle')
    else onSelect(message)
  }
  return (
    <div
      id={`message-${message.id}`}
      className={`row${message.seen ? '' : ' unread'}${selected ? ' selected' : ''}${checked ? ' checked' : ''}`}
      style={{ top: index * ROW_HEIGHT }}
      role="option"
      aria-selected={selected}
      aria-checked={checked}
      aria-setsize={total}
      aria-posinset={index + 1}
      onClick={onClick}
    >
      {/* For the mouse and for touch. The keyboard has x, and the row itself says whether it is checked. */}
      <span
        className="row-check" aria-hidden="true"
        onClick={(event) => {
          event.stopPropagation()
          onCheck(message, event.shiftKey ? 'range' : 'toggle')
        }}
      />
      <span className="row-account" style={{ background: account?.color }} title={account?.label} />
      {!message.seen && <span className="row-unread"><span className="visually-hidden">Unread. </span></span>}
      <span className="row-from">{senderName(message)}</span>
      <span className="row-date">{date}</span>
      <span className="row-subject">{cleanText(message.subject) || '(No subject)'}</span>
      <span className="row-marks">
        {folder && <span className="row-folder">{folder}</span>}
        {message.flagged && <><Glyph className="star">✱</Glyph><span className="visually-hidden">Starred. </span></>}
        {message.hasAttachments && <><ClipIcon /><span className="visually-hidden">Has attachments. </span></>}
      </span>
      <span className="row-snippet">{cleanText(message.snippet)}</span>
      {account && <span className="visually-hidden">Account: {account.label}</span>}
    </div>
  )
})
