import type { Account, Draft } from '@shared/types'
import { needsAttention, whyNotSent } from '../lib/composeChecks'
import { cleanText, formatListDate } from '../lib/format'
import { ClipIcon, EnvelopeArt, Glyph } from './Marks'

interface DraftListProps {
  drafts: Draft[]
  /** The draft in the composer. */
  openId: number | null
  accounts: Map<number, Account>
  now: number
  onOpen: (draft: Draft) => void
  onDiscard: (draft: Draft) => void
}

export const draftTitle = (draft: Pick<Draft, 'subject'>): string => cleanText(draft.subject) || '(No subject)'

export function DraftList({ drafts, openId, accounts, now, onOpen, onDiscard }: DraftListProps) {
  if (drafts.length === 0) {
    return (
      <div className="empty">
        <EnvelopeArt />
        <p>No drafts</p>
      </div>
    )
  }
  return (
    <ul className="list-scroll drafts" aria-label="Drafts">
      {drafts.map((draft) => {
        const account = accounts.get(draft.accountId)
        const title = draftTitle(draft)
        return (
          <li key={draft.id} className={`draft${draft.id === openId ? ' selected' : ''}`}>
            <button
              type="button" className="row" aria-current={draft.id === openId ? 'true' : undefined}
              onClick={() => onOpen(draft)}
            >
              <span className="row-account" style={{ background: account?.color }} title={account?.label} />
              <span className="row-from">{cleanText(draft.to) || 'No recipient yet'}</span>
              <span className="row-date">{formatListDate(draft.updatedAt, now)}</span>
              <span className="row-subject">{title}</span>
              <span className="row-marks">
                {draft.attachments.length > 0 && <><ClipIcon /><span className="visually-hidden">Has attachments. </span></>}
              </span>
              {needsAttention(draft) ? (
                <span className="row-snippet draft-problem">
                  <Glyph>[!]</Glyph> {draft.status === 'unconfirmed' ? 'May have been sent. Open it to check.' : `Not sent. ${whyNotSent(draft.error)}`}
                </span>
              ) : (
                <span className="row-snippet">{cleanText(draft.text.slice(0, 200))}</span>
              )}
              {account && <span className="visually-hidden">Account: {account.label}</span>}
            </button>
            {/* The composer has its own button for the draft that is open in it. */}
            {draft.id !== openId && (
              <button
                type="button" className="icon-button" aria-label={`Discard draft: ${title}`} title="Discard draft"
                onClick={() => onDiscard(draft)}
              >
                <Glyph>×</Glyph>
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}
