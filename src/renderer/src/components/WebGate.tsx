import {
  createContext, use, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode
} from 'react'
import type { SessionState, WebSession } from '../lib/httpApi'
import { plainError, settle } from '../lib/result'
import { Spinner } from './Marks'
import { Nest } from './Nest'
import { Wordmark } from './Wordmark'

export const MIN_PASSWORD = 12

interface WebClient {
  logOut: () => Promise<string | null>
  /** False while live updates are interrupted. */
  connected: boolean
  /** The guard runs before logging out. It returns why that has to wait, or null. */
  beforeLogOut: (guard: LogOutGuard) => () => void
}

type LogOutGuard = () => Promise<string | null>

const WebClientContext = createContext<WebClient | null>(null)

/** Null in the desktop app, which has no login of its own. */
export const useWebClient = (): WebClient | null => use(WebClientContext)

/** Where the mail is kept, for sentences such as "stored on …". */
export const usePlace = (): string => (useWebClient() ? 'your Mamail server' : 'this computer')

type State = { step: 'checking' } | { step: 'error'; error: string } | { step: SessionState }

interface WebGateProps {
  session: WebSession
  children: ReactNode
}

/** Shows the app only to its owner. When the login ends by itself, the app waits behind the login screen. */
export function WebGate({ session, children }: WebGateProps) {
  const [state, setState] = useState<State>({ step: 'checking' })
  const [opened, setOpened] = useState(false)
  const [connected, setConnected] = useState(true)
  const guards = useRef(new Set<LogOutGuard>())
  const beforeLogOut = useCallback((guard: LogOutGuard) => {
    guards.current.add(guard)
    return () => void guards.current.delete(guard)
  }, [])

  const show = useCallback((step: SessionState): void => {
    setState({ step })
    if (step === 'ready') setOpened(true)
  }, [])
  const check = useCallback(async (): Promise<void> => {
    setState({ step: 'checking' })
    const result = await settle(session.check())
    if (result.ok) show(result.value)
    else setState({ step: 'error', error: plainError(result.error) })
  }, [session, show])

  useEffect(() => void check(), [check])
  useEffect(() => session.onSignedOut(() => setState({ step: 'login' })), [session])
  useEffect(() => session.onConnection(setConnected), [session])

  const logOut = useCallback(async (): Promise<string | null> => {
    for (const guard of [...guards.current]) {
      const problem = await guard()
      if (problem) return problem
    }
    const result = await settle(session.logout())
    if (!result.ok) return plainError(result.error)
    // Unlike a login that ran out, this takes the mail off the screen and out of memory.
    setOpened(false)
    setState({ step: 'login' })
    return null
  }, [session])

  const locked = opened && state.step !== 'ready'
  return (
    <>
      {opened && <WebClientContext value={{ logOut, connected, beforeLogOut }}>{children}</WebClientContext>}
      {state.step === 'checking' && !opened && (
        <div className="screen" role="status">
          <Spinner className="delayed" />
          <span className="visually-hidden">Loading</span>
        </div>
      )}
      {state.step === 'error' && (
        <div className="screen" role="alert">
          <h1>Mamail is not answering</h1>
          <p>{state.error}</p>
          <button type="button" className="button primary" onClick={() => void check()}>Try again</button>
        </div>
      )}
      {(state.step === 'setup' || state.step === 'login') && (
        <Cover locked={locked}>
          {state.step === 'setup'
            ? <SetupForm session={session} onDone={() => show('ready')} onLogin={() => show('login')} />
            : <LoginForm session={session} returning={locked} onDone={() => show('ready')} onSetup={() => show('setup')} />}
        </Cover>
      )}
    </>
  )
}

/** Over a waiting app this is a modal dialog, because only that covers dialogs the app has open. */
function Cover({ locked, children }: { locked: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const open = (): void => {
      if (dialog.open) return
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
    open()
    dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus()
    // Some browsers close a dialog on the second Escape whatever the page says.
    dialog.addEventListener('close', open)
    return () => dialog.removeEventListener('close', open)
  }, [locked])
  const content = (
    <div className="welcome gate">
      <div className="welcome-text">{children}</div>
      <Nest />
    </div>
  )
  return locked ? (
    <dialog ref={ref} className="cover" aria-label="Log in" onCancel={(event) => event.preventDefault()}>{content}</dialog>
  ) : (
    <main className="gate-page">{content}</main>
  )
}

function useSubmit(action: () => Promise<string | null>): {
  busy: boolean
  error: string | null
  setError: (error: string | null) => void
  onSubmit: (event: FormEvent) => void
} {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    void action().then((problem) => {
      setBusy(false)
      setError(problem)
    })
  }
  return { busy, error, setError, onSubmit }
}

interface LoginFormProps {
  session: WebSession
  /** The app is still open behind this screen. */
  returning: boolean
  onDone: () => void
  onSetup: () => void
}

function LoginForm({ session, returning, onDone, onSetup }: LoginFormProps) {
  const [password, setPassword] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const { busy, error, onSubmit } = useSubmit(async () => {
    const result = await settle(session.login(password))
    if (result.ok) {
      onDone()
      return null
    }
    setPassword('')
    const state = await settle(session.check())
    if (state.ok && state.value === 'setup') onSetup()
    return plainError(result.error)
  })
  useEffect(() => {
    if (error && !busy) input.current?.focus()
  }, [error, busy])
  return (
    <form onSubmit={onSubmit}>
      <Wordmark large />
      <h1>{returning ? 'Log in again' : 'Log in to Mamail'}</h1>
      <p>{returning ? 'Your login has ended. Everything you had open is still here.' : 'Enter the password of this Mamail server.'}</p>
      <OwnerName />
      <label className="field">
        <span>Password</span>
        <input
          ref={input} type="password" name="password" required autoFocus data-autofocus autoComplete="current-password"
          value={password} readOnly={busy} onChange={(event) => setPassword(event.target.value)}
        />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button type="submit" className="button primary" disabled={busy}>{busy ? 'Logging in…' : 'Log in'}</button>
    </form>
  )
}

/** Password managers want a name to file the password under, although Mamail has only one owner. */
function OwnerName() {
  return (
    <input
      type="text" name="username" autoComplete="username" value="mamail" readOnly tabIndex={-1} aria-hidden="true"
      className="visually-hidden"
    />
  )
}

/** Returns what is wrong with a new password, or null. */
export function checkNewPassword(password: string, repeated: string): string | null {
  if (password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`
  return password === repeated ? null : 'The two passwords are not the same.'
}

function SetupForm({ session, onDone, onLogin }: { session: WebSession; onDone: () => void; onLogin: () => void }) {
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [repeated, setRepeated] = useState('')
  const { busy, error, onSubmit } = useSubmit(async () => {
    const problem = checkNewPassword(password, repeated)
    if (problem) return problem
    const result = await settle(session.setup(code.trim(), password))
    // Setting up may or may not log in at once, and someone else may have been faster.
    const state = await settle(session.check())
    if (result.ok && state.ok && state.value === 'login') {
      const login = await settle(session.login(password))
      if (!login.ok) onLogin()
      else onDone()
      return null
    }
    if (result.ok) {
      onDone()
      return null
    }
    if (state.ok && state.value === 'login') onLogin()
    return plainError(result.error)
  })
  return (
    <form onSubmit={onSubmit}>
      <Wordmark large />
      <h1>Set up Mamail</h1>
      <p>This server has no owner yet. The setup code is in the console where you started the server.</p>
      <OwnerName />
      <label className="field">
        <span>Setup code</span>
        <input
          type="text" name="setup-code" required autoFocus data-autofocus autoComplete="one-time-code" autoCapitalize="none"
          spellCheck={false} className="code-input" value={code} readOnly={busy} onChange={(event) => setCode(event.target.value)}
        />
      </label>
      <label className="field">
        <span>New password, at least {MIN_PASSWORD} characters</span>
        <input
          type="password" name="new-password" required minLength={MIN_PASSWORD} autoComplete="new-password"
          value={password} readOnly={busy} onChange={(event) => setPassword(event.target.value)}
        />
      </label>
      <label className="field">
        <span>Repeat the password</span>
        <input
          type="password" name="repeat-password" required autoComplete="new-password"
          value={repeated} readOnly={busy} onChange={(event) => setRepeated(event.target.value)}
        />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button type="submit" className="button primary" disabled={busy}>{busy ? 'Setting up…' : 'Set password and open Mamail'}</button>
    </form>
  )
}