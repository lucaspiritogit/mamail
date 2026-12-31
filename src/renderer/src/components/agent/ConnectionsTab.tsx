import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { AgentAccess, AgentConnection, NewAgentConnection } from '@shared/types'
import { useApi, useLoaded } from '../../api'
import { formatAgo } from '../../lib/format'
import { plainError, settle } from '../../lib/result'
import { CopyButton } from '../CopyButton'
import { Dialog } from '../Dialog'

const ACCESS: Record<AgentAccess, string> = { read: 'Can read', organize: 'Can read and organize' }

export function ConnectionsTab({ now }: { now: number }) {
  const api = useApi()
  const { value, error, reload } = useLoaded(api.listAgentConnections)
  const [creating, setCreating] = useState(false)
  const [revoking, setRevoking] = useState<AgentConnection | null>(null)
  useEffect(() => api.onEvent((event) => {
    if (event.type === 'agent-changed') reload()
  }), [api, reload])

  return (
    <div className="sheet">
      <div className="sheet-intro">
        <p>
          Connect an agent you already use, such as Claude Code, so that it can work with your mail over MCP. Each
          connection has its own token, and what an agent reads goes to the provider of its model.
        </p>
        <button type="button" className="button primary" onClick={() => setCreating(true)}>New connection</button>
      </div>
      {error && (
        <div className="form-error" role="alert">
          Connections could not be loaded. {plainError(error)}{' '}
          <button type="button" className="button small" onClick={reload}>Try again</button>
        </div>
      )}
      {value?.length === 0 && <p className="sheet-empty muted">No agent is connected.</p>}
      {value && value.length > 0 && (
        <ul className="entries" aria-label="Connections">
          {value.map((connection) => (
            <li key={connection.id}>
              <div className="entry-text">
                <strong>{connection.label}</strong>
                <span className="entry-meta">
                  {ACCESS[connection.access]}. Created {formatAgo(connection.createdAt, now)},{' '}
                  {connection.lastUsedAt === null ? 'never used' : `last used ${formatAgo(connection.lastUsedAt, now)}`}.
                </span>
              </div>
              <button type="button" className="button small" aria-label={`Revoke ${connection.label}`} onClick={() => setRevoking(connection)}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      {creating && <CreateDialog onClose={() => setCreating(false)} onCreated={reload} />}
      {revoking && (
        <RevokeDialog
          connection={revoking}
          onClose={() => setRevoking(null)}
          onRevoked={() => {
            setRevoking(null)
            reload()
          }}
        />
      )}
    </div>
  )
}

/** The token lives only in this dialog's state and is gone when it closes. */
function CreateDialog({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const api = useApi()
  const [label, setLabel] = useState('')
  const [access, setAccess] = useState<AgentAccess>('read')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [created, setCreated] = useState<NewAgentConnection | null>(null)
  const input = useRef<HTMLInputElement>(null)

  const create = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    const result = await settle(api.createAgentConnection({ label: label.trim(), access }))
    setBusy(false)
    if (!result.ok) {
      setError(plainError(result.error))
      input.current?.focus()
      return
    }
    setCreated(result.value)
    onCreated()
  }

  if (created) return <TokenDialog created={created} onClose={onClose} />
  return (
    <Dialog title="New connection" onClose={onClose}>
      <form onSubmit={(event) => void create(event)}>
        <label className="field">
          <span>Name</span>
          <input
            ref={input} data-autofocus required maxLength={60} autoComplete="off" placeholder="Claude Code on my laptop"
            value={label} readOnly={busy} onChange={(event) => setLabel(event.target.value)}
          />
        </label>
        <fieldset className="choices" disabled={busy}>
          <legend>Access</legend>
          <label className="choice">
            <input type="radio" name="access" checked={access === 'read'} onChange={() => setAccess('read')} />
            <span><strong>Can read</strong>List, search and open mail in all your accounts. Changes nothing. If the agent can also use the web or a shell, a malicious email could still try to make it pass on what it reads.</span>
          </label>
          <label className="choice">
            <input type="radio" name="access" checked={access === 'organize'} onChange={() => setAccess('organize')} />
            <span><strong>Can read and organize</strong>Also mark, star, archive, move and trash mail.</span>
          </label>
        </fieldset>
        {access === 'organize' && (
          <div className="hint" role="note">
            <p>
              A malicious email could contain instructions that try to steer the agent, for example to hide a warning
              from your bank in the trash. Every change is listed under Activity and can be undone there, for trashed mail
              until your provider empties the trash. Mamail gives the agent no way to send mail or delete it for good.
            </p>
          </div>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="button primary" disabled={busy}>{busy ? 'Creating…' : 'Create'}</button>
        </div>
      </form>
    </Dialog>
  )
}

export const connectCommand = (url: string, token: string): string =>
  `claude mcp add --transport http --scope user mamail ${url} --header "Authorization: Bearer ${token}"`

function TokenDialog({ created: { connection, token, url }, onClose }: { created: NewAgentConnection; onClose: () => void }) {
  const command = connectCommand(url, token)
  return (
    <Dialog title={`${connection.label} is ready to connect`} onClose={onClose}>
      <p><strong>Copy the token now. It is shown only this once.</strong> Anyone who has it can use this connection.</p>
      <Secret label="For Claude Code, run this in a terminal" value={command} copyLabel="Copy command" primary />
      <Secret label="Token, for other agents" value={token} copyLabel="Copy token" />
      <Secret label="Address" value={url} copyLabel="Copy address" />
      <div className="dialog-actions">
        <button type="button" className="button" data-autofocus onClick={onClose}>Done</button>
      </div>
    </Dialog>
  )
}

function Secret({ label, value, copyLabel, primary = false }: { label: string; value: string; copyLabel: string; primary?: boolean }) {
  return (
    <div className="secret">
      <span className="secret-label">{label}</span>
      <code>{value}</code>
      <div className="secret-copy"><CopyButton text={value} label={copyLabel} primary={primary} /></div>
    </div>
  )
}

interface RevokeDialogProps {
  connection: AgentConnection
  onClose: () => void
  onRevoked: () => void
}

function RevokeDialog({ connection, onClose, onRevoked }: RevokeDialogProps) {
  const api = useApi()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const revoke = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    const result = await settle(api.revokeAgentConnection(connection.id))
    if (result.ok) return onRevoked()
    setBusy(false)
    setError(plainError(result.error))
  }
  return (
    <Dialog title={`Revoke ${connection.label}?`} onClose={() => !busy && onClose()}>
      <p>Its token stops working at once. To connect this agent again, you have to create a new connection.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" data-autofocus disabled={busy} onClick={onClose}>Cancel</button>
        <button type="button" className="button danger" disabled={busy} onClick={() => void revoke()}>
          {busy ? 'Revoking…' : 'Revoke'}
        </button>
      </div>
    </Dialog>
  )
}