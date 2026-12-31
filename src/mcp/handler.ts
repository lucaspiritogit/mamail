import { createHash } from 'node:crypto'
import { createMcpHandler as createSdkHandler } from '@modelcontextprotocol/server'
import type { AgentIdentity, AgentMail } from '../core/agent/access'
import { UserError } from '../core/user-error'
import { createMailServer } from './tools'

export interface McpHandlerOptions {
  engine: AgentMail
  agents: { authenticate(token: string): AgentIdentity | null }
}

const MAX_REQUEST = 256 * 1024
const WINDOW = 60_000
/** Per connection and minute. Enough to tidy up an inbox, too little to turn a whole mailbox upside down unnoticed. */
export const MAX_CHANGE_CALLS = 30
export const MAX_CHANGED_MESSAGES = 500

class ChangeLimiter {
  private readonly windows = new Map<string, { start: number; calls: number; messages: number }>()

  count(key: string, messages: number): void {
    const now = Date.now()
    for (const [other, { start }] of this.windows) if (now - start >= WINDOW) this.windows.delete(other)
    const window = this.windows.get(key) ?? { start: now, calls: 0, messages: 0 }
    if (window.calls >= MAX_CHANGE_CALLS || window.messages + messages > MAX_CHANGED_MESSAGES) {
      const seconds = Math.ceil((window.start + WINDOW - now) / 1000)
      throw new UserError(`Too many changes in a short time. Try again in ${seconds} seconds.`)
    }
    window.calls++
    window.messages += messages
    this.windows.set(key, window)
  }
}

/** RFC 6750: no error code when the request had no credentials at all. */
function unauthorized(hadCredentials: boolean): Response {
  const challenge = 'Bearer realm="mamail"' + (hadCredentials ? ', error="invalid_token"' : '')
  return Response.json(
    {
      error: hadCredentials ? 'invalid_token' : 'unauthorized',
      error_description: 'Create an agent connection in Mamail and send its token as a bearer token.'
    },
    { status: 401, headers: { 'WWW-Authenticate': challenge, 'Cache-Control': 'no-store' } }
  )
}

/**
 * Streamable HTTP without sessions, for protocol version 2026-07-28 and the ones from 2025 and before.
 * The host checks Host and Origin; this checks the token of every request.
 */
export function createMcpHandler({ engine, agents }: McpHandlerOptions): (request: Request) => Promise<Response> {
  const limiter = new ChangeLimiter()
  // What the SDK logs can quote requests, and those can contain mail.
  const silent = (): void => {}
  const sdk = createSdkHandler(
    ({ authInfo }) => {
      const { identity, key } = authInfo!.extra as { identity: AgentIdentity; key: string }
      return createMailServer({ engine, identity, countChange: (messages) => limiter.count(key, messages) })
    },
    {
      maxRequestBodySize: MAX_REQUEST,
      maxSubscriptions: 64,
      logger: { debug: silent, warn: silent }
    }
  )

  return async (request) => {
    const header = request.headers.get('authorization')
    const token = /^Bearer +(\S+) *$/i.exec(header ?? '')?.[1]
    const identity = token ? agents.authenticate(token) : null
    if (!token || !identity) return unauthorized(header !== null)
    // Labels are for people and could repeat, so the limit is per token.
    const key = createHash('sha256').update(token).digest('hex')
    return sdk.fetch(request, {
      authInfo: { token: '', clientId: identity.label, scopes: [identity.access], extra: { identity, key } }
    })
  }
}
