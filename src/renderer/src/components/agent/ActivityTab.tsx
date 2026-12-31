import { useEffect, useState } from 'react'
import type { ActivityEntry } from '@shared/types'
import { useApi, useLoaded } from '../../api'
import { cleanText, formatAgo, formatFullDate } from '../../lib/format'
import { describeDone } from '../../lib/mailActions'
import { plainError } from '../../lib/result'

interface ActivityTabProps {
  now: number
  onUndo: (activityId: number) => Promise<string | null>
}

export function ActivityTab({ now, onUndo }: ActivityTabProps) {
  const api = useApi()
  const { value, error, reload } = useLoaded(api.listActivity)
  const [busy, setBusy] = useState<number | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  useEffect(() => api.onEvent((event) => {
    if (event.type === 'activity-changed') reload()
  }), [api, reload])

  const undo = async (entry: ActivityEntry): Promise<void> => {
    setBusy(entry.id)
    setProblem(null)
    setProblem(await onUndo(entry.id))
    setBusy(null)
    reload()
  }

  return (
    <div className="sheet">
      <div className="sheet-intro"><p>What you and your agents changed, newest first.</p></div>
      {error && (
        <div className="form-error" role="alert">
          Activity could not be loaded. {plainError(error)}{' '}
          <button type="button" className="button small" onClick={reload}>Try again</button>
        </div>
      )}
      {problem && <p className="form-error" role="alert">{problem}</p>}
      {value?.length === 0 && <p className="sheet-empty muted">Nothing was changed yet.</p>}
      {value && value.length > 0 && (
        <ul className="entries" aria-label="Activity">
          {value.map((entry) => (
            <li key={entry.id} className={entry.undone ? 'undone' : ''}>
              <div className="entry-text">
                <strong>{describeDone(entry.action, entry.count, entry.target)}</strong>
                <span className="entry-subjects">
                  {entry.subjects.map((subject) => cleanText(subject) || '(No subject)').join(' · ')}
                  {entry.count > entry.subjects.length && ` and ${entry.count - entry.subjects.length} more`}
                </span>
                <span className="entry-meta" title={formatFullDate(entry.at)}>
                  {entry.actor.kind === 'user' ? 'You' : cleanText(entry.actor.label)}, {formatAgo(entry.at, now)}
                </span>
              </div>
              {entry.undone ? (
                <span className="entry-state muted">Undone</span>
              ) : entry.canUndo ? (
                <button
                  type="button" className="button small" disabled={busy !== null} onClick={() => void undo(entry)}
                  aria-label={`Undo: ${describeDone(entry.action, entry.count, entry.target)}`}
                >
                  {busy === entry.id ? 'Undoing…' : 'Undo'}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}