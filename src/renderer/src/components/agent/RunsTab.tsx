import { useCallback, useEffect, useState, type FormEvent } from 'react'
import type { AgentRun, AgentRunKind, AgentStatus } from '@shared/types'
import { useApi, useLoaded, type Loaded } from '../../api'
import { giveConsent, hasConsent } from '../../lib/consent'
import { formatAgo, formatDuration, formatFullDate } from '../../lib/format'
import { plainError, settle } from '../../lib/result'
import { Dialog } from '../Dialog'
import { Glyph, Spinner } from '../Marks'
import { Markdown } from '../Markdown'
import { SafeLink } from '../SafeLink'
import { usePlace, useWebClient } from '../WebGate'

const KIND: Record<AgentRunKind, string> = { briefing: 'Briefing', organize: 'Organize inbox', ask: 'Question' }
const STATUS: Record<AgentRun['status'], string> = { running: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' }

interface RunsTabProps {
  runs: Loaded<AgentRun[]>
  now: number
  onShowActivity: () => void
}

interface Request {
  kind: AgentRunKind
  prompt: string
}

export function RunsTab({ runs, now, onShowActivity }: RunsTabProps) {
  const api = useApi()
  const status = useLoaded(api.getAgentStatus)
  const [question, setQuestion] = useState('')
  /** Null follows the newest run on wide windows and shows the overview on narrow ones. */
  const [chosen, setChosen] = useState<number | null>(null)
  const [asking, setAsking] = useState<Request | null>(null)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const { reload: reloadStatus } = status
  useEffect(() => api.onEvent((event) => {
    if (event.type === 'agent-changed') reloadStatus()
  }), [api, reloadStatus])

  const list = runs.value ?? []
  const running = list.find((run) => run.status === 'running')
  const shown = list.find((run) => run.id === chosen) ?? list[0]
  const blocked = status.value !== null && (!status.value.installed || status.value.problem !== null)
  const disabled = starting || running !== undefined || blocked

  const start = async (request: Request): Promise<void> => {
    setStarting(true)
    setError(null)
    const result = await settle(api.startAgentRun(request))
    setStarting(false)
    if (!result.ok) {
      setError(plainError(result.error))
      reloadStatus()
      return
    }
    if (request.kind === 'ask') setQuestion('')
    setChosen(result.value.id)
    runs.reload()
  }
  const request = (value: Request): void => {
    if (hasConsent()) void start(value)
    else setAsking(value)
  }
  const ask = (event: FormEvent): void => {
    event.preventDefault()
    if (question.trim() && !disabled) request({ kind: 'ask', prompt: question.trim() })
  }

  return (
    <div className={`runs-layout${chosen === null ? '' : ' has-choice'}`}>
      <div className="runs-side">
        <StatusLine status={status} />
        <div className="run-starters">
          <button type="button" className="starter" disabled={disabled} onClick={() => request({ kind: 'briefing', prompt: '' })}>
            <strong>Briefing</strong>
            <span>What came in and what needs an answer. Changes nothing.</span>
          </button>
          <button type="button" className="starter" disabled={disabled} onClick={() => request({ kind: 'organize', prompt: '' })}>
            <strong>Organize inbox</strong>
            <span>Stars, archives and moves mail. You can undo it under Activity.</span>
          </button>
        </div>
        <form className="question" onSubmit={ask}>
          <label htmlFor="agent-question">Ask about your mail</label>
          <textarea
            id="agent-question" rows={2} maxLength={2000} placeholder="Which invoices are due this month?"
            value={question} onChange={(event) => setQuestion(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              event.currentTarget.form!.requestSubmit()
            }}
          />
          <button type="submit" className="button" disabled={disabled || !question.trim()}>Ask</button>
        </form>
        {running && <p className="side-note muted">One run at a time. The next can start when this one ends.</p>}
        {error && <p className="form-error side-note" role="alert">{error}</p>}
        <h2 className="section-heading">History</h2>
        {runs.error && <p className="side-note" role="alert">Runs could not be loaded. {plainError(runs.error)}</p>}
        {runs.value && list.length === 0 && <p className="side-note muted">No runs yet.</p>}
        <ul className="run-list">
          {list.map((run) => (
            <li key={run.id}>
              <button
                type="button" className="run-item" aria-current={run === shown ? 'true' : undefined}
                onClick={() => setChosen(run.id)}
              >
                <span className="run-name">{run.kind === 'ask' ? run.prompt : KIND[run.kind]}</span>
                <span className={`run-meta${run.status === 'failed' ? ' failed' : ''}`}>
                  {run.status === 'running' ? 'Running' : `${STATUS[run.status]}, ${formatAgo(run.startedAt, now)}`}
                </span>
                {run.status === 'running' && <Spinner />}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="run-pane">
        {chosen !== null && (
          <button type="button" className="action back-button" onClick={() => setChosen(null)}>‹ All runs</button>
        )}
        {shown ? <RunView key={shown.id} run={shown} onShowActivity={onShowActivity} /> : <Explanation />}
      </div>
      {asking && (
        <ConsentDialog
          onClose={() => setAsking(null)}
          onAccept={() => {
            giveConsent()
            setAsking(null)
            void start(asking)
          }}
        />
      )}
    </div>
  )
}

function StatusLine({ status }: { status: Loaded<AgentStatus> }) {
  const { value, error, reload } = status
  if (error) {
    return (
      <div className="agent-status bad" role="status">
        <p>Mamail could not check Claude Code. {plainError(error)}</p>
        <button type="button" className="button small" onClick={reload}>Check again</button>
      </div>
    )
  }
  if (!value) return <div className="agent-status" role="status"><p className="muted">Looking for Claude Code…</p></div>
  const isReady = value.installed && !value.problem
  return (
    <div className={`agent-status${isReady ? '' : ' bad'}`} role="status">
      {isReady ? (
        <p className="muted">Claude Code{value.version ? ` ${value.version}` : ''} is installed.</p>
      ) : (
        <>
          <p><Glyph>[!]</Glyph> {value.problem ?? 'Claude Code was not found next to Mamail.'}</p>
          <SetupHelp />
          <button type="button" className="button small" onClick={reload}>Check again</button>
        </>
      )}
    </div>
  )
}

/** Only instructions: the login is made in Claude Code, and there is deliberately no field for it here. */
function SetupHelp() {
  const isWeb = useWebClient() !== null
  const steps = {
    install: (
      <li key="install">
        Install Claude Code {isWeb ? 'on the computer that runs the Mamail server' : 'on this computer'}.{' '}
        <SafeLink url="https://code.claude.com/docs/en/setup">Instructions</SafeLink>
      </li>
    ),
    login: <li key="login">Run <code>claude</code> in a terminal there and log in.</li>,
    server: (
      <li key="server">
        For a server without a browser, run <code>claude setup-token</code> on any computer and set{' '}
        <code>CLAUDE_CODE_OAUTH_TOKEN</code> in the server’s environment. Then restart Mamail.
      </li>
    )
  }
  return (
    <details>
      <summary>How to set it up</summary>
      <ol className="steps">{steps.install}{steps.login}{steps.server}</ol>
      <p className="muted">Mamail never asks for this login. Do not enter it anywhere in Mamail.</p>
    </details>
  )
}

function Facts() {
  return (
    <ul className="facts">
      <li>Runs use the Claude Code installed next to Mamail, with its own login and its own limits.</li>
      <li>Mamail never sees that login.</li>
      <li>Mail that is read during a run is sent to the model provider.</li>
      <li>
        Briefings and questions only read. “Organize inbox” can also mark, star, archive, move and trash mail. No run can
        send mail or delete it for good.
      </li>
    </ul>
  )
}

function Explanation() {
  return (
    <div className="run-explanation">
      <h2>How runs work</h2>
      <Facts />
    </div>
  )
}

function ConsentDialog({ onClose, onAccept }: { onClose: () => void; onAccept: () => void }) {
  return (
    <Dialog title="Before the first run" onClose={onClose}>
      <Facts />
      <p>
        An email can contain text that tries to steer the agent. Read its results with that in mind, and check Activity
        after it organized your mail.
      </p>
      <p className="muted">Mamail asks this once and remembers your answer in this window’s storage.</p>
      <div className="dialog-actions">
        <button type="button" className="button" data-autofocus onClick={onClose}>Cancel</button>
        <button type="button" className="button primary" onClick={onAccept}>I agree, start the run</button>
      </div>
    </Dialog>
  )
}

function RunView({ run, onShowActivity }: { run: AgentRun; onShowActivity: () => void }) {
  const api = useApi()
  const place = usePlace()
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cancel = async (): Promise<void> => {
    setCancelling(true)
    setError(null)
    const result = await settle(api.cancelAgentRun(run.id))
    if (result.ok) return
    setCancelling(false)
    setError(plainError(result.error))
  }
  const isRunning = run.status === 'running'
  return (
    <article className="run">
      <header className="run-header">
        <h2>{run.kind === 'ask' ? run.prompt : KIND[run.kind]}</h2>
        <p className="run-meta">
          {formatFullDate(run.startedAt)}
          {run.finishedAt !== null && `, took ${formatDuration(run.finishedAt - run.startedAt)}`}
        </p>
      </header>
      {isRunning && (
        <div className="run-progress">
          <span className="sync-progress" aria-hidden="true" />
          <Spinner />
          <p role="status">{cancelling ? 'Stopping…' : 'Reading your mail. This can take a few minutes, and you can go on using Mamail.'}</p>
          <Elapsed since={run.startedAt} />
          <button type="button" className="button small" disabled={cancelling} onClick={() => void cancel()}>Cancel</button>
        </div>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      {run.status === 'failed' && (
        <p className="form-error" role="alert">This run failed. {plainError(run.error)}</p>
      )}
      {run.status === 'cancelled' && (
        <p className="run-note">You cancelled this run.{run.kind === 'organize' && ' Changes it made before that are under Activity.'}</p>
      )}
      {run.text && (
        <>
          <Markdown text={run.text} />
          <footer className="run-foot muted">
            Written by a model from mail on {place}. It can be wrong, and mail can try to mislead it.
          </footer>
        </>
      )}
      {run.status === 'done' && !run.text?.trim() && <p className="run-note">The run ended without a text.</p>}
      {run.kind === 'organize' && !isRunning && (
        <button type="button" className="button run-activity" onClick={onShowActivity}>Show what was changed</button>
      )}
    </article>
  )
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  const tick = useCallback(() => setNow(Date.now()), [])
  useEffect(() => {
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [tick])
  return <span className="elapsed" aria-hidden="true">{formatDuration(now - since)}</span>
}