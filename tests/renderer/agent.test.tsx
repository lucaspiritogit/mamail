// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActivityEntry, AgentConnection, AgentRun, MamailApi, MicrosoftSignInResult, Result } from '@shared/types'
import { App } from '../../src/renderer/src/App'
import { connectCommand } from '../../src/renderer/src/components/agent/ConnectionsTab'
import { WebGate } from '../../src/renderer/src/components/WebGate'
import { forgetConsent } from '../../src/renderer/src/lib/consent'
import type { WebSession } from '../../src/renderer/src/lib/httpApi'
import { fail, mount, ok, type Page } from './harness'

let page: Page
beforeEach(() => {
  page = mount()
  forgetConsent()
})
afterEach(() => page.close())

const run: AgentRun = {
  id: 4, kind: 'briefing', prompt: '', status: 'done', startedAt: 1, finishedAt: 60_001, text: '# Hello\n<img src=x>', error: null
}
const openAgent = async (change: Partial<MamailApi> = {}, tab?: string) => {
  await page.render(page.api(change), <App />)
  await page.click(page.container.querySelector('.agent-item button'))
  if (tab) await page.click(page.all('[role=tab]').find((item) => item.textContent === tab))
}
const text = () => page.container.querySelector('.agent')!.textContent!
const dialog = () => page.container.querySelector('dialog')
const starter = (name: string) => page.all<HTMLButtonElement>('.starter').find((item) => item.textContent!.startsWith(name))!

describe('runs', () => {
  it('asks for consent once, before anything is sent', async () => {
    const startAgentRun = vi.fn(async () => ok({ ...run, status: 'running' as const, text: null, finishedAt: null }))
    await openAgent({ startAgentRun })
    await page.click(starter('Briefing'))
    expect(startAgentRun).not.toHaveBeenCalled()
    expect(dialog()!.textContent).toMatch(/own login and its own limits.*never sees that login.*sent to the model provider/s)
    await page.click(page.button('Cancel'))
    expect(startAgentRun).not.toHaveBeenCalled()
    await page.click(starter('Briefing'))
    await page.click(page.button('I agree, start the run'))
    expect(startAgentRun).toHaveBeenCalledWith({ kind: 'briefing', prompt: '' })
    await page.click(starter('Organize inbox'))
    expect(dialog()).toBeNull()
    expect(startAgentRun).toHaveBeenLastCalledWith({ kind: 'organize', prompt: '' })
  })

  it('shows a result as safe Markdown', async () => {
    await openAgent({ listAgentRuns: async () => ok([run]) })
    expect(page.container.querySelector('.markdown h3')!.textContent).toBe('Hello')
    expect(page.container.querySelector('.markdown img')).toBeNull()
    expect(page.container.querySelector('.markdown')!.textContent).toContain('<img src=x>')
    expect(text()).toContain('took 1 min 0 s')
  })

  it('follows a run, lets it be cancelled and allows only one', async () => {
    let runs: AgentRun[] = [{ ...run, status: 'running', text: null, finishedAt: null }]
    const cancelAgentRun = vi.fn(async () => ok(null))
    await openAgent({ listAgentRuns: async () => ok(runs), cancelAgentRun })
    expect(starter('Briefing').disabled).toBe(true)
    await page.click(page.button('Cancel'))
    expect(cancelAgentRun).toHaveBeenCalledWith(4)
    runs = [{ ...run, status: 'cancelled', text: null }]
    await page.emit({ type: 'agent-changed' })
    await page.settle()
    expect(text()).toContain('You cancelled this run.')
    expect(starter('Briefing').disabled).toBe(false)
  })

  it('shows why a run cannot start or failed', async () => {
    await openAgent({ listAgentRuns: async () => ok([{ ...run, status: 'failed', text: null, error: 'The usage limit is reached.' }]) })
    expect(text()).toContain('This run failed. The usage limit is reached.')
  })

  it('explains the setup and has no field for a login anywhere', async () => {
    await openAgent({
      getAgentStatus: async () => ok({ installed: false, version: null, problem: 'Claude Code was not found.' }),
      listAgentConnections: async () => ok([])
    })
    expect(text()).toContain('Claude Code was not found.')
    for (const step of ['Install Claude Code', 'claude setup-token', 'CLAUDE_CODE_OAUTH_TOKEN', 'server’s environment']) {
      expect(text()).toContain(step)
    }
    expect(starter('Briefing').disabled).toBe(true)
    const fields = () => page.all<HTMLInputElement>('.agent input, .agent textarea, dialog input').map((item) => item.id || item.type)
    expect(fields()).toEqual(['agent-question'])
    await page.click(page.all('[role=tab]')[1])
    await page.click(page.button('New connection'))
    // The name and the two choices of access, nothing else.
    expect([...new Set(fields())]).toEqual(['text', 'radio'])
    await page.click(page.button('Cancel'))
    await page.click(page.all('[role=tab]')[2])
    expect(fields()).toEqual([])
  })
})

describe('connections', () => {
  const connection: AgentConnection = { id: 3, label: 'Laptop', access: 'read', createdAt: 1, lastUsedAt: null }
  const token = 'secret-token-1'

  it('reads only by default, explains the risk, and shows the token once', async () => {
    const createAgentConnection = vi.fn(async () => ok({ connection, token, url: 'http://127.0.0.1:8425/mcp' }))
    let list: AgentConnection[] = []
    await openAgent({ createAgentConnection, listAgentConnections: async () => ok(list) }, 'Connections')
    await page.click(page.button('New connection'))
    const [read, organize] = page.all<HTMLInputElement>('input[type=radio]')
    expect(read!.checked).toBe(true)
    expect(dialog()!.textContent).not.toContain('malicious email could contain instructions')
    await page.click(organize)
    expect(dialog()!.textContent).toContain('malicious email could contain instructions')
    await page.click(read)
    await page.type(dialog()!.querySelector('input'), 'Laptop')
    list = [connection]
    await page.submit(dialog()!.querySelector('form'))
    expect(createAgentConnection).toHaveBeenCalledWith({ label: 'Laptop', access: 'read' })
    expect(dialog()!.textContent).toContain('shown only this once')
    expect(page.all('dialog code').map((item) => item.textContent)).toEqual([
      `claude mcp add --transport http --scope user mamail http://127.0.0.1:8425/mcp --header "Authorization: Bearer ${token}"`,
      token, 'http://127.0.0.1:8425/mcp'
    ])
    await page.click(page.button('Done'))
    expect(document.documentElement.outerHTML).not.toContain(token)
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(token)
    expect(text()).toContain('Laptop')
    await page.click(page.button('New connection'))
    expect(document.documentElement.outerHTML).not.toContain(token)
  })

  it('copies the ready command', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await openAgent({ createAgentConnection: async () => ok({ connection, token, url: 'http://h/mcp' }) }, 'Connections')
    await page.click(page.button('New connection'))
    await page.type(dialog()!.querySelector('input'), 'Laptop')
    await page.submit(dialog()!.querySelector('form'))
    await page.click(page.button('Copy command'))
    expect(writeText).toHaveBeenCalledWith(connectCommand('http://h/mcp', token))
    expect(page.button('Copied')).toBeDefined()
  })

  it('asks before it revokes', async () => {
    const revokeAgentConnection = vi.fn(async (): Promise<Result<null>> => fail('Busy.'))
    await openAgent({ revokeAgentConnection, listAgentConnections: async () => ok([connection]) }, 'Connections')
    await page.click(page.button('Revoke Laptop'))
    expect(revokeAgentConnection).not.toHaveBeenCalled()
    await page.click(page.all('dialog .danger')[0])
    expect(dialog()!.textContent).toContain('Busy.')
    revokeAgentConnection.mockResolvedValueOnce(ok(null))
    await page.click(page.all('dialog .danger')[0])
    expect(revokeAgentConnection).toHaveBeenLastCalledWith(3)
    expect(dialog()).toBeNull()
  })
})

it('lists activity and undoes an entry', async () => {
  const entry: ActivityEntry = {
    id: 8, at: 1, actor: { kind: 'agent', label: 'Laptop' }, action: 'move', target: 'Receipts', count: 5,
    subjects: ['One', 'Two', 'Three'], canUndo: true, undone: false
  }
  let entries: ActivityEntry[] = [entry, { ...entry, id: 7, actor: { kind: 'user' }, action: 'star', count: 1, subjects: ['Four'], canUndo: false }]
  const undoAction = vi.fn(async () => {
    entries = [{ ...entry, undone: true, canUndo: false }, entries[1]!]
    return ok({ activityId: null, changed: 4, failed: [{ messageId: 1, error: 'It is gone.' }] })
  })
  await openAgent({ listActivity: async () => ok(entries), undoAction }, 'Activity')
  expect(text()).toContain('Moved to Receipts: 5 messages')
  expect(text()).toContain('One · Two · Three and 2 more')
  expect(page.all('.entries button')).toHaveLength(1)
  await page.click(page.all('.entries button')[0])
  expect(undoAction).toHaveBeenCalledWith(8)
  expect(text()).toContain('1 message could not be changed back. It is gone.')
  expect(text()).toContain('Undone')
})

describe('Microsoft in the web client', () => {
  const session: WebSession = {
    check: async () => ok('ready'), setup: async () => ok(null), login: async () => ok(null), logout: async () => ok(null),
    onSignedOut: () => () => {}, onConnection: () => () => {}
  }

  it('shows the code and the link, and forgets them after cancelling', async () => {
    const openExternal = vi.fn(async () => ok(null))
    const cancelMicrosoftSignIn = vi.fn(async () => ok(null))
    const api = page.api({
      openExternal, cancelMicrosoftSignIn,
      discoverSettings: async () => ok({ provider: 'outlook', signIn: 'microsoft', imap: null, smtp: null, supported: true, hint: null, helpUrl: null }),
      signInWithMicrosoft: () => new Promise<Result<MicrosoftSignInResult>>(() => {})
    })
    await page.render(api, <WebGate session={session}><App /></WebGate>)
    await page.emit({ type: 'microsoft-code', userCode: 'OLD', verificationUrl: 'https://microsoft.test/' })
    await page.click(page.button('[+]Add account'))
    await page.type(dialog()!.querySelector('input'), 'me@outlook.test')
    await page.submit(dialog()!.querySelector('form'))
    await page.click(page.button('Sign in with Microsoft'))
    expect(dialog()!.textContent).toContain('Asking Microsoft for a code')
    expect(dialog()!.textContent).not.toContain('OLD')
    await page.emit({ type: 'microsoft-code', userCode: 'ABCD-1234', verificationUrl: 'https://www.microsoft.com/link' })
    expect(dialog()!.querySelector('.device-code code')!.textContent).toBe('ABCD-1234')
    expect(dialog()!.textContent).toContain('https://www.microsoft.com/link')
    expect(page.button('Copy code')).toBeDefined()
    expect(openExternal).not.toHaveBeenCalled()
    await page.click(page.button('Open Microsoft’s page'))
    expect(openExternal).toHaveBeenCalledWith('https://www.microsoft.com/link')
    await page.click(page.button('Cancel'))
    expect(cancelMicrosoftSignIn).toHaveBeenCalled()
    await page.click(page.button('Sign in with Microsoft'))
    expect(dialog()!.textContent).not.toContain('ABCD-1234')
  })
})