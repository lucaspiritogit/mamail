import type { IpcMainInvokeEvent } from 'electron'
import { beforeEach, expect, it, vi } from 'vitest'
import { API_METHODS, ipcChannel, type ApiMethod, type Result } from '@shared/types'
import { createHandlers, type HandlerDeps } from '../../src/core/handlers'
import { registerIpc } from '../../src/main/ipc'
import { UserError } from '../../src/core/user-error'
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
  syncNow: vi.fn(() => null),
  applyAction: vi.fn(),
  undoAction: vi.fn(),
  listActivity: vi.fn(() => []),
  searchMessages: vi.fn(),
  listDrafts: vi.fn(() => []),
  createDraft: vi.fn(),
  saveDraft: vi.fn(),
  addDraftAttachment: vi.fn(),
  removeDraftAttachment: vi.fn(),
  discardDraft: vi.fn(),
  sendDraft: vi.fn(),
  cancelSend: vi.fn(),
  suggestRecipients: vi.fn(() => []),
  updateSending: vi.fn()
}

const draft = { id: 1, accountId: 1, to: '', cc: '', bcc: '', subject: '', text: '' }
const file = { draftId: 1, filename: 'a.txt', mimeType: 'text/plain', data: 'aGk=' }
const agents = {
  listConnections: vi.fn(() => []),
  createConnection: vi.fn(),
  revokeConnection: vi.fn(),
  getStatus: vi.fn(),
  startRun: vi.fn(),
  cancelRun: vi.fn(),
  listRuns: vi.fn(() => [])
}
const openExternal = vi.fn(async () => undefined)
let trusted = true

const call = (method: ApiMethod, argument?: unknown): Promise<Result<unknown>> =>
  handlers.get(ipcChannel(method))!({} as IpcMainInvokeEvent, argument)

const valid = { ...account(993), imap: { host: 'imap.example.org', port: 993, secure: true } }

beforeEach(() => {
  vi.clearAllMocks()
  handlers.clear()
  trusted = true
  registerIpc(
    { handle: (channel: string, handler: unknown) => void handlers.set(channel, handler as Handler) } as never,
    {
      handlers: createHandlers({ engine, agents, openExternal } as unknown as HandlerDeps),
      isTrusted: () => trusted
    }
  )
})

it('handles every channel of the contract', () => {
  expect([...handlers.keys()].sort()).toEqual(API_METHODS.map(ipcChannel).sort())
})

it('refuses other senders', async () => {
  trusted = false
  for (const method of API_METHODS) expect((await call(method, 1)).ok).toBe(false)
  for (const method of [...Object.values(engine), ...Object.values(agents), openExternal]) expect(method).not.toHaveBeenCalled()
})

it.each([
  ['discoverSettings', 'nobody'],
  ['discoverSettings', 'a@localhost'],
  ['discoverSettings', { toString: () => 'a@b.com' }],
  ['removeAccount', '1'],
  ['removeAccount', undefined],
  ['getMessage', 1.5],
  ['getMessage', -1],
  ['syncNow', null],
  ['listMessages', undefined],
  ['listMessages', { view: { kind: 'unified', filter: 'all; DROP' }, limit: 10 }],
  ['listMessages', { view: { kind: 'folder' }, limit: 10 }],
  ['listMessages', { view: { kind: 'unified', filter: 'all' }, limit: 0 }],
  ['listMessages', { view: { kind: 'unified', filter: 'all' }, limit: 10, before: { date: 'x', id: 1 } }],
  ['addAccount', { ...valid, password: '' }],
  ['addAccount', { ...valid, username: 'a\r\nA1 DELETE INBOX' }],
  ['addAccount', { ...valid, provider: 'outlook' }],
  ['addAccount', { ...valid, provider: 'unknown' }],
  ['addAccount', { ...valid, imap: { ...valid.imap, host: 'imap.example.org/x' } }],
  ['addAccount', { ...valid, imap: { ...valid.imap, port: 70000 } }],
  ['addAccount', { ...valid, imap: { ...valid.imap, secure: 'no' } }],
  ['signInWithMicrosoft', undefined],
  ['signInWithMicrosoft', { email: 'nobody', label: '', chooseAccount: false }],
  ['signInWithMicrosoft', { email: 'a@outlook.com', label: 'a\nb', chooseAccount: false }],
  ['signInWithMicrosoft', { email: 'a@outlook.com', label: '', chooseAccount: 'yes' }],
  ['signInAgain', 1],
  ['signInAgain', { accountId: '1', chooseAccount: false }],
  ['signInAgain', { accountId: 1 }],
  ['updatePassword', { accountId: 0, password: 'x' }],
  ['updatePassword', { accountId: 1, password: '' }],
  ['updatePassword', { accountId: 1, password: 'a\r\nb' }],
  ['updatePassword', { accountId: 1, password: 5 }],
  ['undoAction', '1'],
  ['applyAction', undefined],
  ['applyAction', { messageIds: [], action: { kind: 'archive' } }],
  ['applyAction', { messageIds: [1], action: { kind: 'delete' } }],
  ['applyAction', { messageIds: [1], action: { kind: 'move' } }],
  ['searchMessages', { text: 'a', limit: 0 }],
  ['createDraft', undefined],
  ['createDraft', { kind: 'new' }],
  ['createDraft', { kind: 'reply', messageId: '1' }],
  ['createDraft', { kind: 'send', messageId: 1 }],
  ['saveDraft', { ...draft, id: 0 }],
  ['saveDraft', { ...draft, accountId: undefined }],
  ['saveDraft', { ...draft, to: ['a@example.org'] }],
  ['saveDraft', { ...draft, subject: 'x'.repeat(1001) }],
  ['saveDraft', { ...draft, text: 'x'.repeat(241 * 1024) }],
  ['addDraftAttachment', { ...file, data: 5 }],
  ['addDraftAttachment', { ...file, filename: undefined }],
  ['addDraftAttachment', { ...file, data: 'A'.repeat(24 * 1024 * 1024 + 4) }],
  ['removeDraftAttachment', { draftId: 1 }],
  ['discardDraft', '1'],
  ['sendDraft', { id: 1 }],
  ['cancelSend', undefined],
  ['suggestRecipients', 1],
  ['updateSending', { accountId: 1, senderName: 'x'.repeat(101), smtp: null }],
  ['updateSending', { accountId: 1, senderName: 'a\r\nBcc: b@example.org', smtp: null }],
  ['updateSending', { accountId: 1, senderName: 'a' }],
  ['updateSending', { accountId: 1, senderName: 'a', smtp: { host: 'smtp.example.org', port: 0, secure: true } }],
  ['openExternal', 'file:///C:/Windows/System32/calc.exe'],
  ['openExternal', 'javascript:alert(1)'],
  ['openExternal', 'ms-settings:about']
] as [ApiMethod, unknown][])('%s rejects %j', async (method, argument) => {
  const result = await call(method, argument)
  expect(result).toEqual({ ok: false, error: expect.any(String) })
  for (const spy of [...Object.values(engine), openExternal]) expect(spy).not.toHaveBeenCalled()
})

it('passes on only the known fields', async () => {
  await call('addAccount', { ...valid, allowPlaintext: true, imap: { ...valid.imap, doSTARTTLS: false } })
  expect(engine.addAccount).toHaveBeenCalledWith(valid)
  const signIn = { email: 'a@outlook.com', label: '', chooseAccount: false }
  await call('signInWithMicrosoft', { ...signIn, endpoints: { token: 'http://evil.test' }, clientId: 'x', imap: valid.imap })
  expect(engine.signInWithMicrosoft).toHaveBeenCalledWith(signIn)
  await call('signInAgain', { accountId: 1, chooseAccount: true, clientId: 'x' })
  expect(engine.signInAgain).toHaveBeenCalledWith({ accountId: 1, chooseAccount: true })
  await call('updatePassword', { accountId: 1, password: 'new', imap: valid.imap })
  expect(engine.updatePassword).toHaveBeenCalledWith({ accountId: 1, password: 'new' })
  await call('saveDraft', { ...draft, status: 'sending', sendAt: 1, attachments: [] })
  expect(engine.saveDraft).toHaveBeenCalledWith(draft)
  await call('addDraftAttachment', { ...file, path: 'C:\\secret.txt' })
  expect(engine.addDraftAttachment).toHaveBeenCalledWith(file)
})

it('takes pasted recipients and text without control characters', async () => {
  await call('saveDraft', { ...draft, to: 'a@example.org\r\nb@example.org', subject: 'a\r\nBcc: x', text: 'a\r\nb\u0000\tc' })
  expect(engine.saveDraft).toHaveBeenCalledWith({
    ...draft, to: 'a@example.org, b@example.org', subject: 'a Bcc: x', text: 'a\nb\tc'
  })
})

it('opens web and mail links', async () => {
  for (const url of ['https://example.org/', 'http://example.org/', 'mailto:a@example.org']) {
    expect(await call('openExternal', url)).toEqual({ ok: true, value: null })
    expect(openExternal).toHaveBeenLastCalledWith(url)
  }
})

it('shows messages meant for the user and hides internal ones', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  engine.getMessage.mockRejectedValueOnce(new UserError('Plain words.'))
  expect(await call('getMessage', 1)).toEqual({ ok: false, error: 'Plain words.' })
  engine.getMessage.mockRejectedValueOnce(new Error('SQLITE_ERROR hunter2'))
  const result = await call('getMessage', 1)
  expect(JSON.stringify([result, log.mock.calls])).not.toContain('hunter2')
  log.mockRestore()
})

it('acts as the user, never as an agent', async () => {
  await call('applyAction', { messageIds: [1, 2], action: { kind: 'archive' }, actor: { kind: 'agent', label: 'x' } })
  expect(engine.applyAction).toHaveBeenCalledWith({ messageIds: [1, 2], action: { kind: 'archive' } }, { kind: 'user' })
  await call('undoAction', 3)
  expect(engine.undoAction).toHaveBeenCalledWith(3, { kind: 'user' })
})
