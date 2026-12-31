import { useMemo, useState, type ReactNode } from 'react'
import type { Account, EmailAddress, MessageDetail } from '@shared/types'
import type { DetailState } from '../api'
import { cleanText, formatFullDate, formatSize, senderName } from '../lib/format'
import { linkify, splitUrl } from '../lib/links'
import { useAlwaysLoadImages } from '../lib/preferences'
import { plainError } from '../lib/result'
import { sanitizeEmailHtml } from '../lib/sanitize'
import { EmailFrame } from './EmailFrame'
import { ClipIcon, Spinner } from './Marks'
import { Nest } from './Nest'
import { SafeLink } from './SafeLink'

interface ReadingPaneProps {
  detail: DetailState & { retry: () => void }
  /** What can be done with the open message. */
  toolbar: ReactNode
  onShowShortcuts: () => void
  accounts: Map<number, Account>
  isSpam: (message: MessageDetail) => boolean
}

export function ReadingPane({ detail, toolbar, accounts, isSpam, onShowShortcuts }: ReadingPaneProps) {
  return (
    <main className="reading" aria-label="Message" tabIndex={-1}>
      {detail.status !== 'none' && toolbar}
      {detail.status === 'none' && (
        <div className="empty resting">
          <Nest />
          <p>Select a message to read it</p>
          <p className="keys">
            <kbd>j</kbd> next <kbd>k</kbd> previous
            <button type="button" className="keys-more" onClick={onShowShortcuts}><kbd>?</kbd> all shortcuts</button>
          </p>
        </div>
      )}
      {detail.status === 'loading' && (
        <div className="empty" role="status">
          <Spinner className="delayed" />
          <span className="visually-hidden">Loading message</span>
        </div>
      )}
      {detail.status === 'error' && (
        <div className="empty" role="alert">
          <h2>This message could not be opened</h2>
          <p>{plainError(detail.error)}</p>
          <button type="button" className="button" onClick={detail.retry}>Try again</button>
        </div>
      )}
      {detail.status === 'ready' && (
        // The key gives every message fresh state, so image permission never carries over.
        <Message
          key={detail.message.id} message={detail.message} account={accounts.get(detail.message.accountId)}
          isSpam={isSpam(detail.message)}
        />
      )}
    </main>
  )
}

function Message({ message, account, isSpam }: { message: MessageDetail; account: Account | undefined; isSpam: boolean }) {
  const [allowedOnce, setAllowedOnce] = useState(false)
  // In spam, a loaded image tells the sender that the address is real.
  const allowRemote = (useAlwaysLoadImages() && !isSpam) || allowedOnce
  const [hoveredUrl, setHoveredUrl] = useState<string | null>(null)
  const html = message.html?.trim() ? message.html : null
  const email = useMemo(() => (html ? sanitizeEmailHtml(html, allowRemote) : null), [html, allowRemote])

  return (
    <article className="message">
      <header className="message-header">
        <h1>{cleanText(message.subject) || '(No subject)'}</h1>
        <div className="message-meta">
          <p className="message-from">
            <strong>{senderName(message)}</strong>
            {message.fromName && <span className="muted">{message.fromAddress}</span>}
          </p>
          <time dateTime={new Date(message.date).toISOString()} className="muted">{formatFullDate(message.date)}</time>
        </div>
        <Recipients label="To" people={message.to} />
        <Recipients label="Cc" people={message.cc} />
        {account && (
          <p className="message-account muted">
            <span className="dot" style={{ background: account.color }} />
            {account.label}
          </p>
        )}
        {message.attachments.length > 0 && (
          <ul className="attachments" aria-label="Attachments">
            {message.attachments.map((file, index) => (
              <li key={index}>
                <ClipIcon />
                <span className="attachment-name">{cleanText(file.filename) || 'Unnamed file'}</span>
                <span className="muted">{formatSize(file.size)}</span>
              </li>
            ))}
          </ul>
        )}
      </header>

      {email && email.blockedRemote > 0 && !allowRemote && (
        <div className="notice" role="note">
          <span className="blocked-image" aria-hidden="true" />
          <span>Remote images are blocked. Loading them can tell the sender that you opened this message.</span>
          <button type="button" className="button small" onClick={() => setAllowedOnce(true)}>Load remote images</button>
        </div>
      )}

      {email ? (
        <EmailFrame key={String(allowRemote)} email={email} allowRemote={allowRemote} onLinkHover={setHoveredUrl} />
      ) : (
        <PlainText text={message.text} onLinkHover={setHoveredUrl} />
      )}
      {hoveredUrl && <LinkDestination url={hoveredUrl} />}
    </article>
  )
}

function Recipients({ label, people }: { label: string; people: EmailAddress[] }) {
  if (people.length === 0) return null
  const names = people.map((person) => cleanText(person.name) || person.address).join(', ')
  const addresses = people.map((person) => person.address).join(', ')
  return (
    <p className="recipients" title={addresses}>
      <span className="meta-label">{label}</span>{names}
    </p>
  )
}

function PlainText({ text, onLinkHover }: { text: string | null; onLinkHover: (url: string | null) => void }) {
  const parts = useMemo(() => linkify(text ?? ''), [text])
  if (!text?.trim()) return <p className="plain-text muted">This message has no content.</p>
  return (
    // Focusable so that the keyboard can scroll it.
    <div className="plain-text" tabIndex={0} role="group" aria-label="Message content">
      {parts.map((part, index) =>
        part.url ? <SafeLink key={index} url={part.url} onHover={onLinkHover}>{part.text}</SafeLink> : part.text
      )}
    </div>
  )
}

function LinkDestination({ url }: { url: string }) {
  const { before, host, after } = splitUrl(url)
  return (
    <div className="link-destination" role="status">
      {before}<strong>{host}</strong>{after}
    </div>
  )
}
