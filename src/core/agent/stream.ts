import { claudeToolNames, MCP_SERVER_NAME } from './access'

export const LOGIN_HELP =
  'Claude Code is not logged in. Open a terminal, run "claude" once and log in there. For a Mamail server, run ' +
  '"claude setup-token" and set CLAUDE_CODE_OAUTH_TOKEN in Mamail\'s environment. Then try again.'
const UPDATE_HELP = 'This version of Claude Code is too old for Mamail. Run "claude update" and try again.'
const UNSAFE =
  'The run was stopped because Claude Code had more than Mamail\'s mail tools available'

const MAX_LINE = 20 * 1024 * 1024
const MAX_ANSWER = 200_000

export type Outcome = { ok: true; text: string } | { ok: false; error: string }

/** One short line of a message from Claude Code, without anything that looks like a secret. */
const excerpt = (text: string): string =>
  text
    .replace(/\b(?:sk-ant-|mamail_)[\w-]+/g, '[removed]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, 200)

/** `text` comes from Claude Code itself, never from the model. */
export function explainFailure(text: string, category = ''): string {
  if (/authentication_failed|oauth_org_not_allowed/.test(category)) return LOGIN_HELP
  if (/not logged in|run \/login|invalid api key|oauth token|failed to authenticate|authentication_error/i.test(text)) {
    return LOGIN_HELP
  }
  if (category === 'billing_error' || /hit your .*(?:limit|budget)|usage limit|spend limit|credit balance/i.test(text)) {
    return `The usage limit of your Claude account is reached. ${excerpt(text)}`.trim()
  }
  if (/unknown option|unknown argument/i.test(text)) return UPDATE_HELP
  if (category === 'overloaded' || category === 'rate_limit' || /overloaded|temporarily limiting|\b(?:429|529)\b/i.test(text)) {
    return 'Claude is busy at the moment. Try again in a few minutes.'
  }
  return text.trim() ? `Claude Code reported a problem: ${excerpt(text)}` : 'Claude Code stopped unexpectedly.'
}

interface Block {
  type?: unknown
  name?: unknown
}

interface StreamMessage {
  type?: unknown
  subtype?: unknown
  tools?: unknown
  mcp_servers?: unknown
  message?: { content?: unknown }
  error?: unknown
  is_error?: unknown
  result?: unknown
}

/** The server refuses what a run may not do, so it is enough here that nothing comes from elsewhere. */
const KNOWN_TOOLS = new Set(claudeToolNames('organize'))

const names = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value : null

/**
 * Reads --output-format stream-json. Checks that the run is isolated before the model has done anything, and calls
 * `stop` as soon as it is not.
 */
export class RunStream {
  private readonly decoder = new TextDecoder()
  private buffer = ''
  private checked = false
  private category = ''
  outcome: Outcome | null = null

  constructor(private readonly stop: () => void) {}

  write(chunk: Uint8Array): void {
    this.buffer += this.decoder.decode(chunk, { stream: true })
    let end: number
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      const text = this.buffer.slice(0, end)
      this.buffer = this.buffer.slice(end + 1)
      this.line(text)
    }
    if (this.buffer.length > MAX_LINE) this.fail('Claude Code sent an answer that Mamail cannot read.')
  }

  end(): void {
    this.line(this.buffer)
    this.buffer = ''
  }

  private fail(error: string): void {
    // The first reason counts, whatever still arrives until the process is gone.
    if (this.outcome && !this.outcome.ok) return
    this.outcome = { ok: false, error }
    this.stop()
  }

  private line(text: string): void {
    if (!text.trim() || (this.outcome && !this.outcome.ok)) return
    let message: StreamMessage
    try {
      message = JSON.parse(text) as StreamMessage
    } catch {
      return
    }
    if (typeof message !== 'object' || message === null) return
    if (message.type === 'system' && message.subtype === 'init') this.checkIsolation(message)
    if (message.type === 'assistant') this.checkAnswer(message)
    if (message.type === 'result') this.readResult(message)
  }

  private checkIsolation(message: StreamMessage): void {
    const tools = names(message.tools)
    const servers = Array.isArray(message.mcp_servers)
      ? (message.mcp_servers as { name?: unknown; status?: unknown }[])
      : null
    if (!tools || !servers) return this.fail('Mamail could not check which tools Claude Code has, so the run was stopped.')

    const extra = [
      ...tools.filter((name) => !KNOWN_TOOLS.has(name)),
      ...servers.filter(({ name }) => name !== MCP_SERVER_NAME).map(({ name }) => `server ${String(name)}`)
    ]
    if (extra.length > 0) return this.fail(`${UNSAFE}: ${excerpt(extra.slice(0, 5).join(', '))}.`)
    if (servers.length === 0 || tools.length === 0) {
      return this.fail('Claude Code could not connect to Mamail. Check that nothing blocks connections to this computer.')
    }
    this.checked = true
  }

  private checkAnswer(message: StreamMessage): void {
    if (typeof message.error === 'string') this.category = message.error
    const content = Array.isArray(message.message?.content) ? (message.message.content as Block[]) : []
    const used = content.filter(({ type }) => typeof type === 'string' && type.endsWith('tool_use'))
    const extra = used.find(({ name }) => typeof name !== 'string' || !KNOWN_TOOLS.has(name))
    if (extra) this.fail(`${UNSAFE}: ${excerpt(String(extra.name))}.`)
  }

  private readResult(message: StreamMessage): void {
    const text = typeof message.result === 'string' ? message.result : ''
    if (message.subtype === 'error_max_turns') {
      return this.fail('Claude needed too many steps and was stopped. Try a smaller request.')
    }
    if (message.is_error !== false || message.subtype !== 'success') return this.fail(explainFailure(text, this.category))
    if (!this.checked) return this.fail('Mamail could not check which tools Claude Code has, so its answer was not used.')
    if (!text.trim()) return this.fail('Claude finished without an answer.')
    this.outcome = { ok: true, text: text.slice(0, MAX_ANSWER) }
  }
}
