import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { expect } from 'vitest'
import type { Account, Draft, Folder, MailEvent, MamailApi, MessageDetail, MessageSummary, Result } from '@shared/types'
import { ApiContext } from '../../src/renderer/src/api'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

export const ok = <T,>(value: T): Result<T> => ({ ok: true, value })
export const fail = (error: string): Result<never> => ({ ok: false, error })
export const account: Account = {
  id: 1, email: 'me@a.test', label: 'Work', provider: 'generic', signIn: 'password', color: '#123456', status: 'idle',
  lastError: null, lastSyncAt: 1, senderName: 'Me', sending: 'ready', smtp: { host: 'smtp.a.test', port: 465, secure: true }
}
export const draft = (change: Partial<Draft> = {}): Draft => ({
  id: 50, accountId: 1, kind: 'new', to: '', cc: '', bcc: '', subject: '', text: '', attachments: [], updatedAt: 1000,
  status: 'editing', sendAt: null, error: null, ...change
})
export const folders: Folder[] = [
  { id: 1, accountId: 1, path: 'INBOX', name: 'Inbox', role: 'inbox', unread: 0 },
  { id: 2, accountId: 1, path: 'Receipts', name: 'Receipts', role: 'other', unread: 0 },
  { id: 3, accountId: 1, path: 'Archive', name: 'Archive', role: 'archive', unread: 0 }
]
export const summary = (id: number, change: Partial<MessageSummary> = {}): MessageSummary => ({
  id, accountId: 1, folderId: 1, subject: `Subject ${id}`, fromName: `Sender ${id}`, fromAddress: 's@a.test', date: id * 1000,
  snippet: '', seen: true, flagged: false, hasAttachments: false, ...change
})
export const detail = (id: number): MessageDetail => ({
  ...summary(id), to: [], cc: [], html: null, text: `Body ${id}`, attachments: []
})

/** Answers that suit every screen; each test replaces what it is about. */
export const defaults: MamailApi = {
  discoverSettings: async () => fail('not used'),
  addAccount: async () => ok(account),
  signInWithMicrosoft: async () => ok({ status: 'done', account }),
  confirmMicrosoftSignIn: async () => ok({ status: 'done', account }),
  cancelMicrosoftSignIn: async () => ok(null),
  signInAgain: async () => ok({ status: 'done', account }),
  updatePassword: async () => ok(account),
  removeAccount: async () => ok(null),
  listAccounts: async () => ok([account]),
  listFolders: async () => ok(folders),
  listMessages: async () => ok({ messages: [], next: null }),
  getMessage: async (id) => ok(detail(id)),
  syncNow: async () => ok(null),
  applyAction: async ({ messageIds }) => ok({ activityId: 7, changed: messageIds.length, failed: [] }),
  undoAction: async () => ok({ activityId: null, changed: 1, failed: [] }),
  listActivity: async () => ok([]),
  searchMessages: async () => ok({ messages: [], next: null }),
  listDrafts: async () => ok([]),
  createDraft: async () => fail('not used'),
  saveDraft: async (input) => ok(draft(input)),
  addDraftAttachment: async () => fail('not used'),
  removeDraftAttachment: async () => fail('not used'),
  discardDraft: async () => ok(null),
  sendDraft: async () => fail('not used'),
  cancelSend: async () => fail('not used'),
  suggestRecipients: async () => ok([]),
  updateSending: async () => ok(account),
  listAgentConnections: async () => ok([]),
  createAgentConnection: async () => fail('not used'),
  revokeAgentConnection: async () => ok(null),
  getAgentStatus: async () => ok({ installed: true, version: '2.0.0', problem: null }),
  startAgentRun: async () => fail('not used'),
  cancelAgentRun: async () => ok(null),
  listAgentRuns: async () => ok([]),
  openExternal: async () => ok(null),
  onEvent: () => () => {}
}

/** One mounted interface with the few gestures that the tests need. */
export function mount() {
  const container = document.body.appendChild(document.createElement('div'))
  const root: Root = createRoot(container)
  const listeners = new Set<(event: MailEvent) => void>()
  const page = {
    container,
    api: (change: Partial<MamailApi> = {}): MamailApi => ({
      ...defaults,
      onEvent: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      ...change
    }),
    emit: (event: MailEvent) => act(async () => listeners.forEach((listener) => listener(event))),
    settle: (ms = 0) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) }),
    async render(api: MamailApi, children: ReactNode) {
      await act(async () => root.render(<ApiContext value={api}>{children}</ApiContext>))
      await page.settle()
    },
    all: <T extends Element = HTMLElement>(selector: string) => [...container.querySelectorAll<T>(selector)],
    button: (text: string) => page.all('button').find((item) => item.textContent === text || item.ariaLabel === text),
    row: (id: number) => container.querySelector<HTMLElement>(`#message-${id}`),
    rows: () => page.all('[role=option]').map((item) => Number(item.id.replace('message-', ''))),
    async click(element: Element | null | undefined, init: MouseEventInit = {}, ms = 0) {
      expect(element).toBeTruthy()
      await act(async () => void element!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init })))
      await page.settle(ms)
    },
    async press(key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) {
      await act(async () => void target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })))
      await page.settle()
    },
    type: (input: Element | null, value: string) =>
      act(async () => {
        const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value)
        input!.dispatchEvent(new Event('input', { bubbles: true }))
      }),
    async submit(form: Element | null = container.querySelector('form')) {
      await act(async () => void form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
      await page.settle()
    },
    async close() {
      await act(async () => root.unmount())
      container.remove()
    }
  }
  return page
}

export type Page = ReturnType<typeof mount>