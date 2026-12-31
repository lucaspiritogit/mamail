import { useState } from 'react'
import type { Draft } from '@shared/types'
import { useApi } from '../api'
import { plainError, settle } from '../lib/result'
import { Dialog } from './Dialog'
import { draftTitle } from './DraftList'

interface DiscardDraftDialogProps {
  draft: Draft
  onClose: () => void
  onDiscarded: () => void
}

export function DiscardDraftDialog({ draft, onClose, onDiscarded }: DiscardDraftDialogProps) {
  const api = useApi()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const discard = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    const result = await settle(api.discardDraft(draft.id))
    if (result.ok) return onDiscarded()
    setBusy(false)
    setError(plainError(result.error))
  }
  return (
    <Dialog title="Discard this draft?" onClose={() => !busy && onClose()}>
      <p>“{draftTitle(draft)}” is deleted for good. This cannot be undone.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" data-autofocus disabled={busy} onClick={onClose}>Keep draft</button>
        <button type="button" className="button danger" disabled={busy} onClick={() => void discard()}>
          {busy ? 'Discarding…' : 'Discard draft'}
        </button>
      </div>
    </Dialog>
  )
}
