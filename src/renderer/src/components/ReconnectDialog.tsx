import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { Account } from '@shared/types'
import { useApi } from '../api'
import { plainError, settle } from '../lib/result'
import { Dialog } from './Dialog'
import { MicrosoftSignIn } from './MicrosoftSignIn'
import { usePlace, useWebClient } from './WebGate'

interface ReconnectDialogProps {
  account: Account
  /** The account works, but Microsoft has not allowed sending yet. */
  toSend?: boolean
  onClose: () => void
  onDone: () => void
}

export const reconnectLabel = (account: Account): string =>
  account.signIn === 'microsoft' ? 'Sign in again' : 'Update password'

/** Gives an account a new login in place, so that its mail does not have to be downloaded again. */
export function ReconnectDialog({ account, toSend = false, onClose, onDone }: ReconnectDialogProps) {
  const api = useApi()
  const isWeb = useWebClient() !== null
  const place = usePlace()
  return (
    <Dialog title={`${reconnectLabel(account)}: ${account.label}`} onClose={onClose}>
      {account.signIn === 'microsoft' ? (
        <MicrosoftSignIn
          email={account.email}
          start={(chooseAccount) => api.signInAgain({ accountId: account.id, chooseAccount })}
          startLabel="Sign in with Microsoft"
          onDone={onDone}
          onClose={onClose}
        >
          {toSend && <p>This account was added when Mamail could only read mail. Microsoft now has to allow sending, too.</p>}
          <p>
            {isWeb
              ? `Mamail shows you a code to enter on Microsoft’s page. There you sign in as ${account.email}.`
              : `Your browser opens a Microsoft page where you sign in as ${account.email}.`}
            {' '}The mail that is already on {place} stays.
          </p>
        </MicrosoftSignIn>
      ) : (
        <PasswordForm account={account} onClose={onClose} onDone={onDone} />
      )}
    </Dialog>
  )
}

const USES_APP_PASSWORD = new Set(['gmail', 'yahoo', 'icloud'])

function PasswordForm({ account, onClose, onDone }: Omit<ReconnectDialogProps, 'toSend'>) {
  const api = useApi()
  const place = usePlace()
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const open = useRef(true)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])
  // A disabled field cannot take the focus, so wait until it is enabled again.
  useEffect(() => {
    if (error && !busy) input.current?.focus()
  }, [error, busy])

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    const request = api.updatePassword({ accountId: account.id, password })
    // The engine has it now; the window should not keep a copy, whatever the outcome.
    setPassword('')
    const result = await settle(request)
    if (!open.current) return
    if (result.ok) return onDone()
    setBusy(false)
    setError(plainError(result.error))
  }

  return (
    <form onSubmit={(event) => void save(event)}>
      <p>
        Enter the current password for {account.email}. It is checked before it is saved,
        and the mail that is already on {place} stays.
      </p>
      {USES_APP_PASSWORD.has(account.provider) && (
        <div className="hint"><p>This provider needs an app password, not your normal password.</p></div>
      )}
      <label className="field">
        <span>Password</span>
        <input
          ref={input} type="password" required data-autofocus autoComplete="off"
          value={password} disabled={busy} onChange={(event) => setPassword(event.target.value)}
        />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="button primary" disabled={busy}>
          {busy ? 'Checking.' : 'Update password'}
        </button>
      </div>
    </form>
  )
}
