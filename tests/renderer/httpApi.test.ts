// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MailEvent } from '@shared/types'
import { createHttpClient, retryDelay, SIGNED_OUT, UNREACHABLE } from '../../src/renderer/src/lib/httpApi'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

class FakeEvents {
  static all: FakeEvents[] = []
  closed = false
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  constructor(readonly url: string) {
    FakeEvents.all.push(this)
  }
  close() {
    this.closed = true
  }
}

/** `answer` gets the path and the parsed body. */
function client(answer: (path: string, body: unknown) => Response | Promise<Response>) {
  const fetch = vi.fn(async (path: string, init: RequestInit = {}) =>
    answer(path, init.body ? JSON.parse(String(init.body)) : undefined))
  const openLink = vi.fn()
  return {
    fetch, openLink,
    ...createHttpClient({
      fetch: fetch as unknown as typeof globalThis.fetch, openLink,
      createEventSource: (url) => new FakeEvents(url) as unknown as EventSource
    })
  }
}
const events = () => FakeEvents.all.at(-1)!

beforeEach(() => {
  FakeEvents.all = []
})
afterEach(() => void vi.useRealTimers())

describe('calls', () => {
  it('posts the argument as JSON and returns the result', async () => {
    const { api, fetch } = client(() => json({ ok: true, value: [1] }))
    expect(await api.getMessage(5)).toEqual({ ok: true, value: [1] })
    const [path, init] = fetch.mock.calls[0]!
    expect(path).toBe('/api/getMessage')
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: '{"argument":5}' })
    expect(init!.headers).toEqual({ 'Content-Type': 'application/json' })
  })

  it('never rejects and explains what went wrong', async () => {
    const results = [
      [() => { throw new TypeError('Failed to fetch') }, UNREACHABLE],
      [() => new Response('<html>Bad gateway</html>', { status: 502 }), UNREACHABLE],
      [() => new Response('<html>ok</html>'), 'makes no sense'],
      [() => json({ ok: false, error: 'The folder is gone.' }), 'The folder is gone.'],
      [() => json({ ok: false, error: 'Too large.' }, 413), 'Too large.'],
      [() => json(null, 500), 'error 500']
    ] as const
    for (const [answer, text] of results) {
      const result = await client(answer).api.listFolders()
      expect(result).toEqual({ ok: false, error: expect.stringContaining(text) })
    }
  })

  it('sets no time limit, so signing in with Microsoft can take minutes', async () => {
    vi.useFakeTimers()
    let finish!: (response: Response) => void
    const { api, fetch } = client(() => new Promise((resolve) => (finish = resolve)))
    const done = vi.fn()
    void api.signInWithMicrosoft({ email: 'a@b.test', label: '', chooseAccount: false }).then(done)
    await vi.advanceTimersByTimeAsync(15 * 60_000)
    expect(done).not.toHaveBeenCalled()
    expect(fetch.mock.calls[0]![1]!.signal).toBeUndefined()
    // The server keeps the connection alive with spaces before the JSON.
    finish(new Response(`   ${JSON.stringify({ ok: true, value: { status: 'cancelled' } })}`))
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toHaveBeenCalledWith({ ok: true, value: { status: 'cancelled' } })
  })

  it('lets a draft outlive its page, but not one that browsers would refuse', async () => {
    const { api, fetch } = client(() => json({ ok: true, value: null }))
    const input = { id: 1, accountId: 1, to: '', cc: '', bcc: '', subject: '', text: 'short' }
    await api.saveDraft(input)
    await api.saveDraft({ ...input, text: 'ñ'.repeat(40_000) })
    await api.sendDraft(1)
    expect(fetch.mock.calls.map(([, init]) => init!.keepalive)).toEqual([true, undefined, undefined])
  })

  it('saves in the usual way when the browser refuses to keep the request alive', async () => {
    const { api, fetch } = client(() => json({ ok: true, value: 'saved' }))
    fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect(await api.saveDraft({ id: 1, accountId: 1, to: '', cc: '', bcc: '', subject: '', text: '' })).toEqual({ ok: true, value: 'saved' })
    expect(fetch.mock.calls.map(([, init]) => init!.keepalive)).toEqual([true, undefined])
  })

  it('explains an upload that was too large or too slow', async () => {
    const input = { draftId: 1, filename: 'a', mimeType: 'text/plain', data: 'YQ==' }
    for (const [status, text] of [[413, 'too large'], [408, 'too slow']] as const) {
      const result = await client(() => new Response('<html>', { status })).api.addDraftAttachment(input)
      expect(result).toEqual({ ok: false, error: expect.stringContaining(text) })
    }
  })

  it('opens only web and mail links, and never asks the server to', async () => {
    const { api, fetch, openLink } = client(() => json({ ok: true, value: null }))
    await api.openExternal('https://a.test/x')
    await api.openExternal('mailto:me@a.test')
    expect((await api.openExternal('javascript:alert(1)')).ok).toBe(false)
    expect((await api.openExternal('file:///c:/')).ok).toBe(false)
    expect(openLink.mock.calls).toEqual([['https://a.test/x'], ['mailto:me@a.test']])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('opens links in a new tab that cannot reach back', async () => {
    const clicked: HTMLAnchorElement[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this)
    })
    await createHttpClient().api.openExternal('https://a.test/')
    click.mockRestore()
    expect(clicked[0]).toMatchObject({ href: 'https://a.test/', target: '_blank', rel: 'noopener noreferrer' })
    expect(document.querySelector('a')).toBeNull()
  })
})

describe('session', () => {
  it('reports a 401 from any call once per call and stops the events', async () => {
    const { api, session } = client(() => json({ ok: false, error: 'x' }, 401))
    const signedOut = vi.fn()
    session.onSignedOut(signedOut)
    api.onEvent(() => {})
    expect(await api.listAccounts()).toEqual({ ok: false, error: SIGNED_OUT })
    expect(signedOut).toHaveBeenCalledTimes(1)
    expect(events().closed).toBe(true)
  })

  it('does not take a wrong password for a lost session', async () => {
    const { session } = client(() => json({ ok: false, error: 'This password is not right.' }, 401))
    const signedOut = vi.fn()
    session.onSignedOut(signedOut)
    expect(await session.login('x')).toEqual({ ok: false, error: 'This password is not right.' })
    expect(signedOut).not.toHaveBeenCalled()
  })

  it('sends setup and login without the argument wrapper and reads the state', async () => {
    const { session, fetch } = client((path) => json(path === '/api/session' ? { state: 'setup' } : { ok: true, value: null }))
    expect(await session.check()).toEqual({ ok: true, value: 'setup' })
    await session.setup('CODE', 'long enough password')
    await session.login('long enough password')
    expect(fetch.mock.calls.map(([path, init]) => [path, init!.body])).toEqual([
      ['/api/session', undefined],
      ['/api/setup', '{"setupCode":"CODE","password":"long enough password"}'],
      ['/api/login', '{"password":"long enough password"}']
    ])
  })
})

describe('events', () => {
  const state = (value: string) => client((path) => (path === '/api/session' ? json({ state: value }) : json({ ok: true, value: null })))

  it('passes events on and ignores broken ones', () => {
    const { api } = state('ready')
    const seen: MailEvent[] = []
    const stop = api.onEvent((event) => seen.push(event))
    expect(events().url).toBe('/api/events')
    events().onmessage!({ data: '{"type":"folders-changed","accountId":3}' })
    events().onmessage!({ data: 'nonsense' })
    events().onmessage!({ data: '{"other":1}' })
    expect(seen).toEqual([{ type: 'folders-changed', accountId: 3 }])
    stop()
    expect(events().closed).toBe(true)
  })

  it('waits longer after each failure, up to 30 seconds', () => {
    expect([0, 1, 2, 3, 4, 5, 20].map(retryDelay)).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000])
  })

  it('connects again and then refreshes everything', async () => {
    vi.useFakeTimers()
    const { api, session } = state('ready')
    const seen: string[] = []
    const connected: boolean[] = []
    api.onEvent((event) => seen.push(event.type))
    session.onConnection((value) => connected.push(value))
    events().onopen!()
    expect(seen).toEqual([])
    events().onerror!()
    await vi.advanceTimersByTimeAsync(999)
    expect(FakeEvents.all).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeEvents.all).toHaveLength(2)
    events().onerror!()
    await vi.advanceTimersByTimeAsync(1999)
    expect(FakeEvents.all).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeEvents.all).toHaveLength(3)
    events().onopen!()
    expect(seen).toEqual(['accounts-changed', 'activity-changed', 'agent-changed'])
    expect(connected).toEqual([true, false, false, true])
    // The waiting starts from the beginning after a success.
    events().onerror!()
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeEvents.all).toHaveLength(4)
  })

  it('returns to the login screen when the stream ended with the session, and refreshes after it', async () => {
    vi.useFakeTimers()
    const { api, session } = state('login')
    const seen: string[] = []
    const signedOut = vi.fn()
    api.onEvent((event) => seen.push(event.type))
    session.onSignedOut(signedOut)
    events().onerror!()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(signedOut).toHaveBeenCalledTimes(1)
    expect(FakeEvents.all).toHaveLength(1)
    await session.login('password')
    expect(FakeEvents.all).toHaveLength(2)
    expect(seen).toContain('accounts-changed')
  })

  it('stays disconnected after the last listener left', async () => {
    vi.useFakeTimers()
    const { api } = state('ready')
    const stop = api.onEvent(() => {})
    events().onerror!()
    stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeEvents.all).toHaveLength(1)
  })
})