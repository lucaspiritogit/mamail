import { useState } from 'react'
import type { Account } from '@shared/types'
import { useApi } from '../api'
import { plainError, settle } from '../lib/result'
import { Dialog } from './Dialog'
import { usePlace } from './WebGate'

interface RemoveAccountDialogProps {
  account: Account
  onClose: () => void
  onRemoved: () => void
}

export function RemoveAccountDialog({ account, onClose, onRemoved }: RemoveAccountDialogProps) {
  const api = useApi()
  const place = usePlace()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const remove = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    const result = await settle(api.removeAccount(account.id))
    if (result.ok) return onRemoved()
    setBusy(false)
    setError(plainError(result.error))
  }

  return (
    <Dialog title={`Remove ${account.label}?`} onClose={() => !busy && onClose()}>
      <p>
        This removes {account.email}, its downloaded messages and its drafts from {place}.
        Mail on the server is not affected, and you can add the account again later.
      </p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" data-autofocus disabled={busy} onClick={onClose}>Cancel</button>
        <button type="button" className="button danger" disabled={busy} onClick={() => void remove()}>
          {busy ? 'Removing…' : 'Remove account'}
        </button>
      </div>
    </Dialog>
  )
}
