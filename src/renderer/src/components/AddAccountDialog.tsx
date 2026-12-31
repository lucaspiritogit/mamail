import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { Account, DiscoveredSettings, ServerSettings } from '@shared/types'
import { useApi } from '../api'
import { plainError, settle } from '../lib/result'
import { Dialog } from './Dialog'
import { MicrosoftSignIn } from './MicrosoftSignIn'
import { SafeLink } from './SafeLink'
import { useWebClient } from './WebGate'

interface AddAccountDialogProps {
  onClose: () => void
  onAdded: (account: Account) => void
}

interface ServerForm {
  host: string
  port: string
  secure: boolean
}

type Step = 'email' | 'unsupported' | 'login' | 'microsoft'

const NOTHING_FOUND: DiscoveredSettings = {
  provider: 'generic', signIn: 'password', imap: null, smtp: null, supported: true, hint: null, helpUrl: null
}

function toForm(settings: ServerSettings | null, defaultPort: number): ServerForm {
  return settings
    ? { host: settings.host, port: String(settings.port), secure: settings.secure }
    : { host: '', port: String(defaultPort), secure: true }
}

function toSettings(form: ServerForm): ServerSettings {
  return { host: form.host.trim(), port: Number(form.port), secure: form.secure }
}

export function AddAccountDialog({ onClose, onAdded }: AddAccountDialogProps) {
  const api = useApi()
  const isWeb = useWebClient() !== null
  const [step, setStep] = useState<Step>('email')
  const [email, setEmail] = useState('')
  const [found, setFound] = useState<DiscoveredSettings>(NOTHING_FOUND)
  const [label, setLabel] = useState('')
  const [password, setPassword] = useState('')
  const [username, setUsername] = useState('')
  const [imap, setImap] = useState<ServerForm>(() => toForm(null, 993))
  const [smtp, setSmtp] = useState<ServerForm>(() => toForm(null, 465))
  const [advanced, setAdvanced] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [canSetUpManually, setCanSetUpManually] = useState(false)
  const open = useRef(true)
  const stepRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])
  useEffect(() => {
    stepRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus()
  }, [step])

  const showLogin = (settings: DiscoveredSettings): void => {
    setFound(settings)
    setLabel(email.trim())
    setUsername(email.trim())
    setImap(toForm(settings.imap, 993))
    setSmtp(toForm(settings.smtp, 465))
    setAdvanced(settings.imap === null)
    setError(null)
    setStep('login')
  }

  const discover = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    const result = await settle(api.discoverSettings(email.trim()))
    if (!open.current) return
    setBusy(false)
    if (!result.ok) {
      setError(plainError(result.error))
      setCanSetUpManually(true)
    } else if (!result.value.supported) {
      setFound(result.value)
      setStep('unsupported')
    } else if (result.value.signIn === 'microsoft') {
      setFound(result.value)
      setLabel(email.trim())
      setStep('microsoft')
    } else showLogin(result.value)
  }

  const add = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    // Google shows app passwords in groups of four; the spaces are not part of the password.
    const secret = /^[a-z]{4}(?: [a-z]{4}){3}$/.test(password.trim()) ? password.replace(/ /g, '') : password
    const request = api.addAccount({
      email: email.trim(),
      label: label.trim() || email.trim(),
      username: username.trim() || email.trim(),
      password: secret,
      provider: found.provider,
      imap: toSettings(imap),
      smtp: smtp.host.trim() ? toSettings(smtp) : null
    })
    // The engine has it now; the window should not keep a copy, whatever the outcome.
    setPassword('')
    const result = await settle(request)
    if (result.ok) return onAdded(result.value)
    if (!open.current) return
    setBusy(false)
    setError(plainError(result.error))
    stepRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus()
  }

  const back = (): void => {
    setPassword('')
    setError(null)
    setCanSetUpManually(false)
    setStep('email')
  }

  const help = (found.hint || found.helpUrl) && (
    <div className="hint">
      {found.hint && <p>{found.hint}</p>}
      {found.helpUrl && <p><SafeLink url={found.helpUrl}>Open instructions in your browser</SafeLink></p>}
    </div>
  )

  const usesMicrosoft = found.signIn === 'microsoft'
  const title =
    step === 'microsoft' ? 'Sign in with Microsoft'
    : step !== 'unsupported' ? 'Add account'
    : usesMicrosoft ? 'Microsoft sign-in is not set up yet'
    : 'This account is not supported yet'

  return (
    <Dialog title={title} onClose={onClose}>
      <div ref={stepRef}>
        {step === 'email' && (
          <form onSubmit={(event) => void discover(event)}>
            <p className="muted">Mamail looks up the server settings for you.</p>
            <label className="field">
              <span>Email address</span>
              <input
                type="email" required data-autofocus autoComplete="off" spellCheck={false}
                value={email} disabled={busy}
                onChange={(event) => {
                  setEmail(event.target.value)
                  setCanSetUpManually(false)
                }}
              />
            </label>
            {error && <p className="form-error" role="alert">{error}</p>}
            <div className="dialog-actions">
              {canSetUpManually && (
                <button type="button" className="button push" onClick={() => showLogin(NOTHING_FOUND)}>
                  Set up manually
                </button>
              )}
              <button type="button" className="button" onClick={onClose}>Cancel</button>
              <button type="submit" className="button primary" disabled={busy}>
                {busy ? 'Looking up settings…' : 'Continue'}
              </button>
            </div>
          </form>
        )}

        {step === 'unsupported' && (
          <>
            {usesMicrosoft ? (
              <p>
                {email.trim()} is a Microsoft mailbox. This version of Mamail cannot sign in to Microsoft yet,
                and a password will not work, so the account cannot be added for now.
              </p>
            ) : (
              <>
                <p>
                  {email.trim()} needs a sign-in method that Mamail does not have yet.
                  A password will not work, so there is nothing to enter here.
                </p>
                {help}
              </>
            )}
            <div className="dialog-actions">
              <button type="button" className="button" onClick={back}>Use another address</button>
              <button type="button" className="button primary" data-autofocus onClick={onClose}>Close</button>
            </div>
          </>
        )}

        {step === 'microsoft' && (
          <MicrosoftSignIn
            email={email.trim()}
            start={(chooseAccount) =>
              api.signInWithMicrosoft({
                email: email.trim(),
                // Left alone, the name follows the address of the mailbox, which may turn out to be another one.
                label: label.trim() === email.trim() ? '' : label.trim(),
                chooseAccount
              })
            }
            startLabel="Sign in with Microsoft"
            onDone={onAdded}
            onClose={onClose}
            onBack={back}
          >
            <p>
              {isWeb
                ? `Mamail shows you a code to enter on Microsoft’s page. There you sign in as ${email.trim()} and allow Mamail to read your mail.`
                : `Your browser opens a Microsoft page where you sign in as ${email.trim()} and allow Mamail to read your mail.`}
              {' '}Mamail never sees your password.
            </p>
            <label className="field">
              <span>Account name</span>
              <input value={label} maxLength={100} onChange={(event) => setLabel(event.target.value)} />
            </label>
          </MicrosoftSignIn>
        )}

        {step === 'login' && (
          <form onSubmit={(event) => void add(event)}>
            <p className="muted">
              {found.imap
                ? `Settings found for ${email.trim()}.`
                : `No settings were found for ${email.trim()}. Enter the server details from your email provider.`}
            </p>
            {help}
            <label className="field">
              <span>Password</span>
              <input
                type="password" required data-autofocus autoComplete="off"
                value={password} disabled={busy} onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            <label className="field">
              <span>Account name</span>
              <input value={label} disabled={busy} onChange={(event) => setLabel(event.target.value)} />
            </label>
            <details open={advanced} onToggle={(event) => setAdvanced(event.currentTarget.open)}>
              <summary>Advanced</summary>
              <label className="field">
                <span>User name</span>
                <input
                  autoComplete="off" spellCheck={false} value={username} disabled={busy}
                  onChange={(event) => setUsername(event.target.value)}
                />
              </label>
              <ServerFields title="Incoming mail (IMAP)" ports={[993, 143]} required
                value={imap} disabled={busy} onChange={setImap} />
              <ServerFields title="Outgoing mail (SMTP, optional)" ports={[465, 587]}
                value={smtp} disabled={busy} onChange={setSmtp} />
            </details>
            {error && <p className="form-error" role="alert">{error}</p>}
            <div className="dialog-actions">
              <button type="button" className="button push" disabled={busy} onClick={back}>Back</button>
              <button type="button" className="button" onClick={onClose}>Cancel</button>
              <button
                type="submit" className="button primary" disabled={busy}
                // The browser cannot point at a missing field inside a closed section.
                onClick={() => !imap.host.trim() && setAdvanced(true)}
              >
                {busy ? 'Signing in…' : 'Add account'}
              </button>
            </div>
          </form>
        )}
      </div>
    </Dialog>
  )
}

interface ServerFieldsProps {
  title: string
  /** Usual ports for TLS and for STARTTLS. */
  ports: [number, number]
  required?: boolean
  value: ServerForm
  disabled: boolean
  onChange: (value: ServerForm) => void
}

function ServerFields({ title, ports, required = false, value, disabled, onChange }: ServerFieldsProps) {
  const setSecure = (secure: boolean): void => {
    const [from, to] = secure ? [ports[1], ports[0]] : ports
    onChange({ ...value, secure, port: value.port === String(from) ? String(to) : value.port })
  }
  return (
    <fieldset disabled={disabled}>
      <legend>{title}</legend>
      <label className="field">
        <span>Server</span>
        <input
          required={required} autoComplete="off" spellCheck={false} placeholder="mail.example.com"
          value={value.host} onChange={(event) => onChange({ ...value, host: event.target.value })}
        />
      </label>
      <div className="field-pair">
        <label className="field">
          <span>Port</span>
          <input
            type="number" min={1} max={65535} required={required || value.host.trim() !== ''}
            value={value.port} onChange={(event) => onChange({ ...value, port: event.target.value })}
          />
        </label>
        <label className="field">
          <span>Security</span>
          <select value={value.secure ? 'tls' : 'starttls'} onChange={(event) => setSecure(event.target.value === 'tls')}>
            <option value="tls">TLS</option>
            <option value="starttls">STARTTLS</option>
          </select>
        </label>
      </div>
    </fieldset>
  )
}
