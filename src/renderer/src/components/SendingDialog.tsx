import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { Account } from '@shared/types'
import { useApi } from '../api'
import { plainError, settle } from '../lib/result'
import { Dialog } from './Dialog'
import { ServerFields, SMTP_PORTS, toForm, toSettings } from './ServerFields'

interface SendingDialogProps {
  account: Account
  onClose: () => void
  onSaved: () => void
  /** Starts the sign-in that a Microsoft account may need before it can send. */
  onSignInAgain: () => void
}

/** Everything about sending that belongs to one account. */
export function SendingDialog({ account, onClose, onSaved, onSignInAgain }: SendingDialogProps) {
  const api = useApi()
  const isMicrosoft = account.signIn === 'microsoft'
  const [name, setName] = useState(account.senderName)
  const [smtp, setSmtp] = useState(() => toForm(account.smtp, SMTP_PORTS[0]))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const open = useRef(true)
  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    const result = await settle(
      api.updateSending({
        accountId: account.id, senderName: name.trim(),
        smtp: isMicrosoft || !smtp.host.trim() ? null : toSettings(smtp)
      })
    )
    if (!open.current) return
    if (result.ok) return onSaved()
    setBusy(false)
    setError(plainError(result.error))
  }

  return (
    <Dialog title={`Sending settings: ${account.label}`} onClose={onClose}>
      <form onSubmit={(event) => void save(event)}>
        {account.sending === 'no-server' && (
          <p>
            Mamail does not know the server that sends mail for {account.email}. Your email provider lists it as
            “outgoing mail” or “SMTP”.
          </p>
        )}
        {account.sending === 'sign-in-again' && (
          <div className="hint">
            <p>Microsoft has not allowed Mamail to send from this account yet.</p>
            <button type="button" className="button small" onClick={onSignInAgain}>Sign in again</button>
          </div>
        )}
        <label className="field">
          <span>Your name, as recipients see it</span>
          <input
            data-autofocus autoComplete="name" maxLength={100} value={name} disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        {isMicrosoft ? (
          <p className="muted field-note">Microsoft accounts send through Microsoft’s own server.</p>
        ) : (
          <>
            <ServerFields
              title="Outgoing mail (SMTP)" ports={SMTP_PORTS} required={account.smtp !== null}
              value={smtp} disabled={busy} onChange={setSmtp}
            />
            <p className="muted field-note">Mamail logs in to this server to check it before it saves anything.</p>
          </>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="button primary" disabled={busy}>
            {busy ? (isMicrosoft ? 'Saving…' : 'Checking…') : 'Save'}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
