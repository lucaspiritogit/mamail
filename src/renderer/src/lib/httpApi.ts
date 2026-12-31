import { API_METHODS, type ApiMethod, type MailEvent, type MamailApi, type Result } from '@shared/types'
import { safeLinkUrl } from './links'

export type SessionState = 'setup' | 'login' | 'ready'

/** What only the web client has: the owner's login to the Mamail server. */
export interface WebSession {
  /** Asks the server where things stand. */
  check(): Promise<Result<SessionState>>
  setup(setupCode: string, password: string): Promise<Result<null>>
  login(password: string): Promise<Result<null>>
  logout(): Promise<Result<null>>
  /** Called when the server no longer accepts this session. */
  onSignedOut(listener: () => void): () => void
  /** Called with false when live updates stop, and with true when they are back. */
  onConnection(listener: (connected: boolean) => void): () => void
}

type EventSourceLike = Pick<EventSource, 'close' | 'onopen' | 'onerror' | 'onmessage'>

export interface HttpOptions {
  fetch?: typeof fetch
  createEventSource?: (url: string) => EventSourceLike
  openLink?: (url: string) => void
}

export const SIGNED_OUT = 'You were logged out of Mamail. Log in again to continue.'
export const UNREACHABLE = 'Mamail’s server could not be reached. Check that it is running and that you are online.'
const BROKEN = 'Mamail’s server gave an answer that makes no sense. Try again.'

/** Browsers let a page finish requests of up to 64 KB after it was closed. */
const KEEPALIVE_LIMIT = 60_000

const FIRST_RETRY = 1000
const LAST_RETRY = 30_000

/** Waits 1, 2, 4 … up to 30 seconds. */
export const retryDelay = (attempt: number): number => Math.min(LAST_RETRY, FIRST_RETRY * 2 ** attempt)

/** After a gap nobody knows what was missed, so everything is loaded again. */
const REFRESH_ALL: MailEvent[] = [{ type: 'accounts-changed' }, { type: 'activity-changed' }, { type: 'agent-changed' }]

function openLinkInBrowser(url: string): void {
  const link = document.createElement('a')
  link.href = url
  link.rel = 'noopener noreferrer'
  // mailto: goes to the mail program; a new tab for it would stay empty.
  if (!url.startsWith('mailto:')) link.target = '_blank'
  document.body.append(link)
  link.click()
  link.remove()
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

function toEvent(data: unknown): MailEvent | null {
  try {
    const event: unknown = JSON.parse(String(data))
    return isRecord(event) && typeof event.type === 'string' ? (event as MailEvent) : null
  } catch {
    return null
  }
}

/** MamailApi over HTTP, for the web client. Like the desktop bridge, no call ever rejects. */
export function createHttpClient(options: HttpOptions = {}): { api: MamailApi; session: WebSession } {
  const request = options.fetch ?? ((url, init) => fetch(url, init))
  const createEventSource = options.createEventSource ?? ((url) => new EventSource(url))
  const openLink = options.openLink ?? openLinkInBrowser

  const signedOut = new Set<() => void>()
  const connection = new Set<(connected: boolean) => void>()
  const listeners = new Set<(event: MailEvent) => void>()

  let source: EventSourceLike | null = null
  let retry: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let missedEvents = false
  /** Changes whenever the stream is stopped, so that a late session check cannot restart it. */
  let stream = 0

  const emit = (event: MailEvent): void => {
    for (const listener of [...listeners]) listener(event)
  }

  const stopEvents = (): void => {
    stream++
    clearTimeout(retry)
    retry = undefined
    source?.close()
    source = null
  }

  const loseSession = (): void => {
    if (listeners.size > 0) missedEvents = true
    stopEvents()
    for (const listener of [...signedOut]) listener()
  }

  const startEvents = (): void => {
    if (listeners.size === 0 || source || typeof (options.createEventSource ?? globalThis.EventSource) === 'undefined') return
    clearTimeout(retry)
    retry = undefined
    const opened = createEventSource('/api/events')
    source = opened
    opened.onopen = () => {
      attempt = 0
      for (const listener of [...connection]) listener(true)
      if (!missedEvents) return
      missedEvents = false
      REFRESH_ALL.forEach(emit)
    }
    opened.onmessage = ({ data }) => {
      const event = toEvent(data)
      if (event) emit(event)
    }
    opened.onerror = () => {
      if (source !== opened) return
      stopEvents()
      missedEvents = true
      const current = stream
      const delay = retryDelay(attempt++)
      // An EventSource cannot tell why it failed, so ask: the login may have ended.
      void session.check().then((state) => {
        if (current !== stream) return
        if (state.ok && state.value !== 'ready') return loseSession()
        for (const listener of [...connection]) listener(false)
        retry = setTimeout(startEvents, delay)
      })
    }
  }

  const retryNow = (): void => {
    if (retry !== undefined && document.visibilityState === 'visible') startEvents()
  }
  if (typeof document !== 'undefined') {
    // Phones stop everything in the background; do not make the owner wait for the timer.
    window.addEventListener('online', retryNow)
    document.addEventListener('visibilitychange', retryNow)
  }

  /** There is no time limit on purpose: signing in with Microsoft takes minutes. */
  const send = async (path: string, init: RequestInit): Promise<{ status: number; body: unknown } | null> => {
    try {
      const response = await request(path, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', ...init
      })
      return { status: response.status, body: await response.json().catch(() => null) }
    } catch {
      return null
    }
  }
  const post = async (path: string, argument: unknown, outlivesPage = false): ReturnType<typeof send> => {
    const body = JSON.stringify(argument)
    const init: RequestInit = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }
    if (outlivesPage && new Blob([body]).size <= KEEPALIVE_LIMIT) {
      const answer = await send(path, { ...init, keepalive: true })
      if (answer) return answer
      // The limit counts for all such requests together, so this one may have been refused by the browser.
    }
    return send(path, init)
  }

  const errorFor = (status: number, body: unknown): string => {
    if (isRecord(body) && typeof body.error === 'string' && body.error) return body.error
    if (status === 413) return 'This is too large for Mamail’s server, or for the proxy in front of it.'
    if (status === 408) return 'The connection was too slow, and Mamail’s server stopped waiting. Try again.'
    if (status === 429) return 'Too many attempts. Wait a moment, then try again.'
    if (status === 502 || status === 503 || status === 504) return UNREACHABLE
    return status >= 400 ? `Mamail’s server could not do that (error ${status}). Try again.` : BROKEN
  }

  const call = async (method: ApiMethod, argument: unknown): Promise<Result<unknown>> => {
    const answer = await post(`/api/${method}`, { argument }, method === 'saveDraft')
    if (!answer) return { ok: false, error: UNREACHABLE }
    if (answer.status === 401) {
      loseSession()
      return { ok: false, error: SIGNED_OUT }
    }
    const { status, body } = answer
    if (status < 400 && isRecord(body) && body.ok === true) return { ok: true, value: body.value }
    return { ok: false, error: errorFor(status, body) }
  }

  /** For setup, login and logout, where 401 means "wrong", not "signed out". */
  const act = async (path: string, body: unknown, rejected: string): Promise<Result<null>> => {
    const answer = await post(path, body)
    if (!answer) return { ok: false, error: UNREACHABLE }
    const failed = answer.status >= 400 || (isRecord(answer.body) && answer.body.ok === false)
    if (!failed) return { ok: true, value: null }
    const hasReason = isRecord(answer.body) && typeof answer.body.error === 'string' && answer.body.error !== ''
    const wrong = answer.status === 401 || answer.status === 403
    return { ok: false, error: wrong && !hasReason ? rejected : errorFor(answer.status, answer.body) }
  }

  const session: WebSession = {
    async check() {
      const answer = await send('/api/session', { method: 'GET' })
      if (!answer) return { ok: false, error: UNREACHABLE }
      if (answer.status === 401) return { ok: true, value: 'login' }
      const { body } = answer
      const state = isRecord(body) ? body.state : null
      if (answer.status < 400 && (state === 'setup' || state === 'login' || state === 'ready')) {
        return { ok: true, value: state }
      }
      return { ok: false, error: errorFor(answer.status, body) }
    },
    async setup(setupCode, password) {
      return act('/api/setup', { setupCode, password }, 'This setup code is not right. Copy it again from the server’s console.')
    },
    async login(password) {
      const result = await act('/api/login', { password }, 'This password is not right.')
      if (result.ok) {
        REFRESH_ALL.forEach(emit)
        startEvents()
      }
      return result
    },
    async logout() {
      const result = await act('/api/logout', {}, SIGNED_OUT)
      if (result.ok) {
        missedEvents = false
        stopEvents()
      }
      return result
    },
    onSignedOut(listener) {
      signedOut.add(listener)
      return () => void signedOut.delete(listener)
    },
    onConnection(listener) {
      connection.add(listener)
      return () => void connection.delete(listener)
    }
  }

  const methods = Object.fromEntries(
    API_METHODS.map((method) => [method, (argument?: unknown) => call(method, argument)])
  ) as unknown as Omit<MamailApi, 'onEvent'>

  const api: MamailApi = {
    ...methods,
    // The server's own browser, if it has one, is the wrong place for this.
    async openExternal(url) {
      const safe = safeLinkUrl(url)
      if (!safe) return { ok: false, error: 'This link cannot be opened.' }
      openLink(safe)
      return { ok: true, value: null }
    },
    onEvent(listener) {
      listeners.add(listener)
      startEvents()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) stopEvents()
      }
    }
  }
  return { api, session }
}
