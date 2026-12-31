import type { IpcMainInvokeEvent } from 'electron'
import { beforeEach, expect, it, vi } from 'vitest'
import { IPC, type Result } from '@shared/types'
import { registerIpc, type IpcDeps } from '../../src/main/ipc'
import { UserError } from '../../src/main/user-error'
import { account } from './helpers'

type Handler = (event: IpcMainInvokeEvent, argument: unknown) => Promise<Result<unknown>>

const handlers = new Map<string, Handler>()
const engine = {
  discoverSettings: vi.fn(),
  addAccount: vi.fn(),
  signInWithMicrosoft: vi.fn(),
  confirmMicrosoftSignIn: vi.fn(),
  cancelMicrosoftSignIn: vi.fn(() => null),
  signInAgain: vi.fn(),
  updatePassword: vi.fn(),
  removeAccount: vi.fn(),
  listAccounts: vi.fn(() => []),
  listFolders: vi.fn(() => []),
  listMessages: vi.fn(),
  getMessage: vi.fn(),
  syncNow: vi.fn(() => null)
}
const openExternal = vi.fn(async () => undefined)
let trusted = true

const call = (channel: string, argument?: unknown): Promise<Result<unknown>> =>
  handlers.get(channel)!({} as IpcMainInvokeEvent, argument)

const valid = { ...account(993), imap: { host: 'imap.example.org', port: 993, secure: true } }

beforeEach(() => {
  vi.clearAllMocks()
  handlers.clear()
  trusted = true
  registerIpc(
    { handle: (channel: string, handler: unknown) => void handlers.set(channel, handler as Handler) } as never,
    { engine: engine as unknown as IpcDeps['engine'], openExternal, isTrusted: () => trusted }
  )
})

it('handles every channel of the contract', () => {
  const { event: _event, ...channels } = IPC
  expect([...handlers.keys()].sort()).toEqual(Object.values(channels).sort())
})

it('refuses other senders', async () => {
  trusted = false
  for (const channel of handlers.keys()) expect((await call(channel, 1)).ok).toBe(false)
  for (const method of Object.values(engine)) expect(method).not.toHaveBeenCalled()
})

it.each([
  [IPC.discoverSettings, 'nobody'],
  [IPC.discoverSettings, 'a@localhost'],
  [IPC.discoverSettings, { toString: () => 'a@b.com' }],
  [IPC.removeAccount, '1'],
  [IPC.removeAccount, undefined],
  [IPC.getMessage, 1.5],
  [IPC.getMessage, -1],
  [IPC.syncNow, null],
  [IPC.listMessages, undefined],
  [IPC.listMessages, { view: { kind: 'unified', filter: 'all; DROP' }, limit: 10 }],
  [IPC.listMessages, { view: { kind: 'folder' }, limit: 10 }],
  [IPC.listMessages, { view: { kind: 'unified', filter: 'all' }, limit: 0 }],
  [IPC.listMessages, { view: { kind: 'unified', filter: 'all' }, limit: 10, before: { date: 'x', id: 1 } }],
  [IPC.addAccount, { ...valid, password: '' }],
  [IPC.addAccount, { ...valid, username: 'a\r\nA1 DELETE INBOX' }],
  [IPC.addAccount, { ...valid, provider: 'outlook' }],
  [IPC.addAccount, { ...valid, provider: 'unknown' }],
  [IPC.addAccount, { ...valid, imap: { ...valid.imap, host: 'imap.example.org/x' } }],
  [IPC.addAccount, { ...valid, imap: { ...valid.imap, port: 70000 } }],
  [IPC.addAccount, { ...valid, imap: { ...valid.imap, secure: 'no' } }],
  [IPC.signInWithMicrosoft, undefined],
  [IPC.signInWithMicrosoft, { email: 'nobody', label: '', chooseAccount: false }],
  [IPC.signInWithMicrosoft, { email: 'a@outlook.com', label: 'a\nb', chooseAccount: false }],
  [IPC.signInWithMicrosoft, { email: 'a@outlook.com', label: '', chooseAccount: 'yes' }],
  [IPC.signInAgain, 1],
  [IPC.signInAgain, { accountId: '1', chooseAccount: false }],
  [IPC.signInAgain, { accountId: 1 }],
  [IPC.updatePassword, { accountId: 0, password: 'x' }],
  [IPC.updatePassword, { accountId: 1, password: '' }],
  [IPC.updatePassword, { accountId: 1, password: 'a\r\nb' }],
  [IPC.updatePassword, { accountId: 1, password: 5 }],
  [IPC.openExternal, 'file:///C:/Windows/System32/calc.exe'],
  [IPC.openExternal, 'javascript:alert(1)'],
  [IPC.openExternal, 'ms-settings:about']
])('%s rejects %j', async (channel, argument) => {
  const result = await call(channel, argument)
  expect(result).toEqual({ ok: false, error: expect.any(String) })
  for (const method of [...Object.values(engine), openExternal]) expect(method).not.toHaveBeenCalled()
})

it('passes on only the known fields', async () => {
  await call(IPC.addAccount, { ...valid, allowPlaintext: true, imap: { ...valid.imap, doSTARTTLS: false } })
  expect(engine.addAccount).toHaveBeenCalledWith(valid)
  const signIn = { email: 'a@outlook.com', label: '', chooseAccount: false }
  await call(IPC.signInWithMicrosoft, { ...signIn, endpoints: { token: 'http://evil.test' }, clientId: 'x', imap: valid.imap })
  expect(engine.signInWithMicrosoft).toHaveBeenCalledWith(signIn)
  await call(IPC.signInAgain, { accountId: 1, chooseAccount: true, clientId: 'x' })
  expect(engine.signInAgain).toHaveBeenCalledWith({ accountId: 1, chooseAccount: true })
  await call(IPC.updatePassword, { accountId: 1, password: 'new', imap: valid.imap })
  expect(engine.updatePassword).toHaveBeenCalledWith({ accountId: 1, password: 'new' })
})

it('opens web and mail links', async () => {
  for (const url of ['https://example.org/', 'http://example.org/', 'mailto:a@example.org']) {
    expect(await call(IPC.openExternal, url)).toEqual({ ok: true, value: null })
    expect(openExternal).toHaveBeenLastCalledWith(url)
  }
})

it('shows messages meant for the user and hides internal ones', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  engine.getMessage.mockRejectedValueOnce(new UserError('Plain words.'))
  expect(await call(IPC.getMessage, 1)).toEqual({ ok: false, error: 'Plain words.' })
  engine.getMessage.mockRejectedValueOnce(new Error('SQLITE_ERROR hunter2'))
  const result = await call(IPC.getMessage, 1)
  expect(JSON.stringify([result, log.mock.calls])).not.toContain('hunter2')
  log.mockRestore()
})
