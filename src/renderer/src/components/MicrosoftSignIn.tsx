import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Account, MicrosoftSignInResult, Result } from '@shared/types'
import { useApi } from '../api'
import { plainError, settle } from '../lib/result'
import { splitUrl } from '../lib/links'
import { CopyButton } from './CopyButton'
import { Spinner } from './Marks'
import { useWebClient } from './WebGate'

interface MicrosoftSignInProps {
  /** The address the user expects to sign in with. */
  email: string
  /** Opens the browser. `chooseAccount` asks Microsoft to show the list of accounts. */
  start: (chooseAccount: boolean) => Promise<Result<MicrosoftSignInResult>>
  startLabel: string
  onDone: (account: Account) => void
  onClose: () => void
  onBack?: () => void
  /** Shown before the browser opens. */
  children: ReactNode
}

type State =
  | { step: 'ready' }
  | { step: 'waiting'; adding: boolean }
  | { step: 'different'; signedInAs: string; mailbox: string }
  | { step: 'wrong'; signedInAs: string }

/** Everything between the button and a finished sign-in. Passwords are only ever typed in the browser. */
export function MicrosoftSignIn({ email, start, startLabel, onDone, onClose, onBack, children }: MicrosoftSignInProps) {
  const api = useApi()
  const [state, setState] = useState<State>({ step: 'ready' })
  const [error, setError] = useState<string | null>(null)
  const element = useRef<HTMLDivElement>(null)
  /** Changes with every attempt, so that a late answer to an earlier one is ignored. */
  const attempt = useRef(0)
  const open = useRef(false)
  const isWeb = useWebClient() !== null
  const [code, setCode] = useState<{ userCode: string; verificationUrl: string } | null>(null)

  // Without a way back from Microsoft's page, the server sends a code to type in there.
  useEffect(
    () =>
      api.onEvent((event) => {
        if (event.type === 'microsoft-code' && open.current) setCode(event)
      }),
    [api]
  )

  useEffect(
    () => () => {
      attempt.current++
      // Closing the dialog in any way also ends the sign-in, and forgets one that waits for an answer.
      if (open.current) void settle(api.cancelMicrosoftSignIn())
      open.current = false
    },
    [api]
  )
  useEffect(() => {
    element.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus()
  }, [state.step])

  const run = async (request: () => Promise<Result<MicrosoftSignInResult>>, adding = false): Promise<void> => {
    const current = ++attempt.current
    open.current = true
    setError(null)
    setCode(null)
    setState({ step: 'waiting', adding })
    const result = await settle(request())
    if (current !== attempt.current) return
    open.current = result.ok && result.value.status === 'different-address'
    if (!result.ok) {
      setError(plainError(result.error))
      setState({ step: 'ready' })
      return
    }
    const { value } = result
    if (value.status === 'done') onDone(value.account)
    else if (value.status === 'different-address') {
      setState({ step: 'different', signedInAs: value.signedInAs, mailbox: value.mailbox })
    } else if (value.status === 'wrong-account') setState({ step: 'wrong', signedInAs: value.signedInAs })
    else setState({ step: 'ready' })
  }

  const cancel = (): void => {
    attempt.current++
    open.current = false
    void settle(api.cancelMicrosoftSignIn())
    setState({ step: 'ready' })
  }

  const chooseAnother = (
    // Focused first, so that pressing Enter cannot add the wrong mailbox by accident.
    <button type="button" className="button" data-autofocus onClick={() => void run(() => start(true))}>
      Use another account
    </button>
  )

  return (
    <div ref={element} className="microsoft">
      {state.step === 'ready' && (
        <>
          {children}
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="dialog-actions">
            {onBack && <button type="button" className="button push" onClick={onBack}>Back</button>}
            <button type="button" className="button" onClick={onClose}>Cancel</button>
            <button
              type="button" className="button primary" data-autofocus
              onClick={() => void run(() => start(false))}
            >
              {startLabel}
            </button>
          </div>
        </>
      )}

      {state.step === 'waiting' && (
        <>
          {code && !state.adding && <DeviceCode {...code} />}
          <div className="waiting" role="status">
            <Spinner />
            <p>{state.adding ? 'Opening the mailbox.' : isWeb && !code ? 'Asking Microsoft for a code…' : code ? 'Waiting for you to finish on Microsoft’s page…' : 'Waiting for you to finish in your browser.'}</p>
          </div>
          {!state.adding && !isWeb && !code && (
            <p className="muted">
              Microsoft opened a page there. If it shows an error or says that approval is needed, choose Cancel here.
            </p>
          )}
          <div className="dialog-actions">
            <button type="button" className="button" data-autofocus onClick={cancel}>Cancel</button>
          </div>
        </>
      )}

      {state.step === 'different' && (
        <>
          <div role="alert">
            <p>You entered <strong>{email}</strong>, but signed in to Microsoft as <strong>{state.signedInAs}</strong>.</p>
            <p>
              Continue only if both belong to the same Microsoft account, for example when one is an alias of the other.
              The mailbox will be added as <strong>{state.mailbox}</strong>.
            </p>
          </div>
          <div className="dialog-actions">
            <button type="button" className="button push" onClick={cancel}>Cancel</button>
            {chooseAnother}
            <button
              type="button" className="button primary"
              onClick={() => void run(() => api.confirmMicrosoftSignIn(), true)}
            >
              Add this mailbox
            </button>
          </div>
        </>
      )}

      {state.step === 'wrong' && (
        <>
          <p className="form-error" role="alert">
            You signed in as {state.signedInAs}, which is not the Microsoft account of {email}. Nothing was changed.
          </p>
          <div className="dialog-actions">
            <button type="button" className="button" onClick={onClose}>Cancel</button>
            <button
              type="button" className="button primary" data-autofocus onClick={() => void run(() => start(true))}
            >
              Use another account
            </button>
          </div>
        </>
      )}
    </div>
  )
}

/** Shown once the server knows the code. Announced, because it appears without a key press. */
function DeviceCode({ userCode, verificationUrl }: { userCode: string; verificationUrl: string }) {
  const api = useApi()
  const { before, host, after } = splitUrl(verificationUrl)
  return (
    <div className="device" role="status">
      <p>1. Copy this code.</p>
      <div className="device-code">
        <code>{userCode}</code>
        <CopyButton text={userCode} label="Copy code" />
      </div>
      <p>2. Open Microsoft’s page, enter the code and sign in there.</p>
      <div className="device-link">
        <button type="button" className="button primary" onClick={() => void api.openExternal(verificationUrl)}>
          Open Microsoft’s page
        </button>
        <span className="link-target">{before}<strong>{host}</strong>{after}</span>
      </div>
    </div>
  )
}