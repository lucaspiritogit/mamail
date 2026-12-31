import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import type {
  AgentConnection,
  AgentRun,
  AgentRunKind,
  AgentStatus,
  CreateAgentConnectionInput,
  MailEvent,
  NewAgentConnection,
  StartAgentRunInput
} from '@shared/types'
import { AgentStore } from '../db/agent-store'
import { UserError } from '../user-error'
import { id } from '../validate'
import type { AgentIdentity } from './access'
import { claudeStatus, NOT_INSTALLED, runClaude, type Run } from './claude'
import { findClaude, type Environment } from './executable'
import { RUN_KINDS, systemPrompt, userPrompt } from './prompts'

export interface AgentServiceOptions {
  /** Only its database is used here. The mail itself goes through src/mcp. */
  engine: { readonly database: Database }
  onEvent: (event: MailEvent) => void
  /** Address for outside agents, which can be the public one. */
  mcpUrl: () => string
  /** Loopback address for runs on this computer, so that they never leave it. Defaults to mcpUrl. */
  runMcpUrl?: () => string
  /** Replaced in tests only. */
  env?: Environment
  timeoutMs?: number
}

const TOKEN = /^mamail_[A-Za-z0-9_-]{43}$/
const MAX_CONNECTIONS = 50
const MAX_PROMPT = 4000
const TOUCH_EVERY = 60_000
const RUN_TIMEOUT = 10 * 60_000
const INTERRUPTED = 'Mamail was closed during this run.'

const createToken = (): string => `mamail_${randomBytes(32).toString('base64url')}`
const hash = (token: string): Buffer => createHash('sha256').update(token).digest()

const RESERVED = new Set(Object.values(RUN_KINDS).map(({ label }) => label.toLowerCase()))

function object(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new UserError(`Invalid ${what}.`)
  return value as Record<string, unknown>
}

function connectionInput(value: unknown): CreateAgentConnectionInput {
  const { label, access } = object(value, 'connection')
  if (typeof label !== 'string' || label.length > 60 || /[\p{Cc}\p{Cf}]/u.test(label)) {
    throw new UserError('The name must be plain text with at most 60 characters.')
  }
  if (!label.trim()) throw new UserError('Enter a name for this connection.')
  if (access !== 'read' && access !== 'organize') throw new UserError('Choose what this connection may do.')
  return { label: label.trim(), access }
}

function runInput(value: unknown): StartAgentRunInput {
  const { kind, prompt } = object(value, 'run')
  if (typeof kind !== 'string' || !Object.hasOwn(RUN_KINDS, kind)) throw new UserError('Invalid kind of run.')
  if (typeof prompt !== 'string') throw new UserError('Invalid text.')
  if (prompt.length > MAX_PROMPT) throw new UserError(`The text can have at most ${MAX_PROMPT} characters.`)
  const text = prompt.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim()
  if (kind === 'ask' && !text) throw new UserError('Enter a question.')
  return { kind: kind as AgentRunKind, prompt: text }
}

interface ActiveRun {
  id: number
  /** Null as soon as the run is being stopped. Exists only in memory. */
  tokenHash: Buffer | null
  identity: AgentIdentity
  process: Run
  end: 'cancelled' | 'closed' | null
  finished: Promise<void>
}

/** Outside agents that may connect to Mamail, and runs of the Claude Code that is installed on this computer. */
export class AgentService {
  private readonly store: AgentStore
  private readonly env: Environment
  private active: ActiveRun | null = null
  private status: Promise<AgentStatus> | null = null
  private stopped = false

  constructor(private readonly options: AgentServiceOptions) {
    this.store = new AgentStore(options.engine.database)
    this.env = options.env ?? process.env
    this.store.failRunning(INTERRUPTED, Date.now())
  }

  listConnections(): AgentConnection[] {
    return this.store.listConnections()
  }

  createConnection(value: unknown): NewAgentConnection {
    const { label, access } = connectionInput(value)
    const existing = this.store.listConnections()
    // The name is how changes are told apart in the activity list, and which changes an agent may undo.
    if (RESERVED.has(label.toLowerCase()) || existing.some((entry) => entry.label.toLowerCase() === label.toLowerCase())) {
      throw new UserError('There is already a connection with this name.')
    }
    if (existing.length >= MAX_CONNECTIONS) throw new UserError('There are too many connections. Remove one first.')
    const url = this.options.mcpUrl()
    const token = createToken()
    const connection = this.store.addConnection(label, access, hash(token), Date.now())
    this.changed()
    return { connection, token, url }
  }

  revokeConnection(value: unknown): null {
    if (!this.store.removeConnection(id(value, 'connection'))) throw new UserError('This connection no longer exists.')
    this.changed()
    return null
  }

  /** Called for every MCP request, so revoking works at once. */
  authenticate(token: string): AgentIdentity | null {
    if (this.stopped || typeof token !== 'string' || !TOKEN.test(token)) return null
    const tokenHash = hash(token)
    const run = this.active
    if (run?.tokenHash && timingSafeEqual(run.tokenHash, tokenHash)) return { ...run.identity }

    const connection = this.store.findConnection(tokenHash)
    if (!connection) return null
    const now = Date.now()
    if (connection.lastUsedAt === null || Math.abs(now - connection.lastUsedAt) >= TOUCH_EVERY) {
      this.store.touchConnection(connection.id, now)
      this.changed()
    }
    return { label: connection.label, access: connection.access }
  }

  getStatus(): Promise<AgentStatus> {
    this.status ??= claudeStatus(this.env).finally(() => {
      this.status = null
    })
    return this.status
  }

  startRun(value: unknown): AgentRun {
    const { kind, prompt } = runInput(value)
    if (this.stopped) throw new UserError('Mamail is closing.')
    if (this.active) throw new UserError('Claude is already working. Wait until it is done, or stop it first.')
    const program = findClaude(this.env)
    if (!program) throw new UserError(NOT_INSTALLED)

    const { access, label, maxTurns } = RUN_KINDS[kind]
    const mcpUrl = (this.options.runMcpUrl ?? this.options.mcpUrl)()
    const token = createToken()
    const run = this.store.addRun(kind, prompt, Date.now())
    let process: Run
    try {
      process = runClaude(program, this.env, {
        systemPrompt: systemPrompt(kind),
        prompt: userPrompt(kind, prompt),
        access,
        maxTurns,
        mcpUrl,
        token,
        timeoutMs: this.options.timeoutMs ?? RUN_TIMEOUT
      })
    } catch {
      this.store.finishRun(run.id, { status: 'failed', text: null, error: 'Claude Code could not be started.' }, Date.now())
      this.changed()
      throw new UserError('Claude Code could not be started.')
    }
    const active: ActiveRun = {
      id: run.id,
      tokenHash: hash(token),
      identity: { label, access },
      process,
      end: null,
      finished: Promise.resolve()
    }
    this.active = active
    active.finished = this.follow(active).catch((error: unknown) => {
      console.error('Saving an agent run failed:', (error as Error)?.name)
    })
    this.changed()
    return run
  }

  private async follow(run: ActiveRun): Promise<void> {
    const outcome = await run.process.done
    this.active = null
    this.store.finishRun(
      run.id,
      run.end === 'cancelled'
        ? { status: 'cancelled', text: null, error: null }
        : run.end === 'closed'
          ? { status: 'failed', text: null, error: INTERRUPTED }
          : outcome.ok
            ? { status: 'done', text: outcome.text, error: null }
            : { status: 'failed', text: null, error: outcome.error },
      Date.now()
    )
    this.changed()
  }

  private async end(run: ActiveRun, reason: 'cancelled' | 'closed'): Promise<void> {
    run.end ??= reason
    // Before the process is gone, so that it cannot change anything else.
    run.tokenHash = null
    run.process.kill()
    await run.finished
  }

  /** Resolves once Claude Code is gone. Harmless when the run is already over. */
  async cancelRun(value: unknown): Promise<null> {
    const runId = id(value, 'run')
    if (this.active?.id === runId) await this.end(this.active, 'cancelled')
    return null
  }

  listRuns(): AgentRun[] {
    return this.store.listRuns()
  }

  /** Call it before the engine closes the database. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.active) await this.end(this.active, 'closed')
  }

  private changed(): void {
    this.options.onEvent({ type: 'agent-changed' })
  }
}
