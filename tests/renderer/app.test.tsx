// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  Account, AddAccountInput, DiscoveredSettings, MailEvent, MessageDetail, MessageSummary, MicrosoftSignInInput,
  MicrosoftSignInResult, MamailApi, Result
} from '@shared/types'
import { ApiContext } from '../../src/renderer/src/api'
import { App } from '../../src/renderer/src/App'
import { connectLinks } from '../../src/renderer/src/components/EmailFrame'
import { setAlwaysLoadImages } from '../../src/renderer/src/lib/preferences'
import { defaults } from './harness'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ok = <T,>(value: T): Result<T> => ({ ok: true, value })
const account: Account = {
  id: 1, email: 'me@a.test', label: 'Work', provider: 'generic', signIn: 'password', color: '#123456', status: 'idle', lastError: null, lastSyncAt: 1,
  senderName: '', sending: 'ready', smtp: null
}
const summary = (id: number): MessageSummary => ({
  id, accountId: 1, folderId: 1, subject: `Subject ${id}`, fromName: `Sender ${id}`, fromAddress: 's@a.test', date: id * 1000,
  snippet: '', seen: true, flagged: false, hasAttachments: false
})
const detail = (id: number): MessageDetail => ({
  ...summary(id), to: [], cc: [], html: `<p>Body ${id}</p><img src="https://t.test/${id}.gif">`, text: null, attachments: []
})
const discovered: DiscoveredSettings = {
  provider: 'gmail', signIn: 'password', imap: { host: 'imap.a.test', port: 993, secure: true }, smtp: null, supported: true,
  hint: 'Create an app password.', helpUrl: 'https://help.test/app'
}

let root: Root
let container: HTMLElement
let emit: (event: MailEvent) => void
let messages: MessageSummary[]

function api(change: Partial<MamailApi> = {}): MamailApi {
  return {
    ...defaults,
    discoverSettings: async () => ok(discovered),
    addAccount: async () => ok(account),
    signInWithMicrosoft: async () => ok({ status: 'done' as const, account }),
    confirmMicrosoftSignIn: async () => ok({ status: 'done' as const, account }),
    cancelMicrosoftSignIn: async () => ok(null),
    signInAgain: async () => ok({ status: 'done' as const, account }),
    updatePassword: async () => ok(account),
    removeAccount: async () => ok(null),
    listAccounts: async () => ok([account]),
    listFolders: async () => ok([{ id: 1, accountId: 1, path: 'INBOX', name: 'Inbox', role: 'inbox' as const, unread: 2 }]),
    listMessages: async () => ok({ messages, next: null }),
    getMessage: async (id) => ok(detail(id)),
    syncNow: async () => ok(null),
    openExternal: async () => ok(null),
    onEvent: (listener) => {
      emit = listener
      return () => {}
    },
    ...change
  }
}

const settle = (ms = 0) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) })
const render = async (value: MamailApi) => {
  await act(async () => root.render(<ApiContext value={value}><App /></ApiContext>))
  await settle()
}
const all = <T extends Element = HTMLElement>(selector: string) => [...container.querySelectorAll<T>(selector)]
const button = (text: string) => all('button').find((item) => item.textContent!.includes(text) || item.ariaLabel === text)
const click = async (element: Element | undefined, wait = 0) => {
  expect(element).toBeDefined()
  await act(async () => (element as HTMLElement).click())
  await settle(wait)
}
const type = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
const submit = async () => {
  await act(async () => {
    container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
  await settle()
}
const frame = () => container.querySelector('iframe')!
const row = (id: number) => container.querySelector(`#message-${id}`)!

beforeEach(() => {
  messages = [summary(3), summary(2), summary(1)]
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setAlwaysLoadImages(false)
  container.remove()
})

describe('reading', () => {
  it('renders HTML only in a sandboxed frame with remote images blocked', async () => {
    await render(api())
    await click(row(3), 90)
    expect(frame().getAttribute('sandbox')).toBe('allow-same-origin')
    expect(frame().getAttribute('srcdoc')).toContain('img-src data:;')
    expect(frame().getAttribute('srcdoc')).not.toContain('t.test')
    expect(container.querySelector('.message img')).toBeNull()
  })

  it('loads remote images for one message only and resets afterwards', async () => {
    await render(api())
    await click(row(3), 90)
    await click(button('Load remote images'))
    expect(frame().getAttribute('srcdoc')).toContain('img-src data: https:;')
    expect(frame().getAttribute('srcdoc')).toContain('https://t.test/3.gif')
    expect(button('Load remote images')).toBeUndefined()
    for (const id of [2, 3]) {
      await click(row(id), 90)
      expect(frame().getAttribute('srcdoc')).toContain(`Body ${id}`)
      expect(frame().getAttribute('srcdoc')).toContain('img-src data:;')
      expect(button('Load remote images')).toBeDefined()
    }
  })

  it('always loads images once the setting is on, but never in spam', async () => {
    const inbox = { id: 1, accountId: 1, path: 'INBOX', name: 'Inbox', role: 'inbox' as const, unread: 0 }
    messages = [summary(3), { ...summary(2), folderId: 7 }]
    await render(api({
      listFolders: async () => ok([inbox, { ...inbox, id: 7, path: 'Spam', name: 'Spam', role: 'junk' as const }]),
      getMessage: async (id) => ok({ ...detail(id), folderId: id === 2 ? 7 : 1 })
    }))
    await click(row(3), 90)
    expect(frame().getAttribute('srcdoc')).not.toContain('t.test')
    await click(button('Settings'))
    const box = container.querySelector<HTMLInputElement>('dialog input[type=checkbox]')!
    expect(box.checked).toBe(false)
    await click(box)
    // The open message follows at once.
    expect(frame().getAttribute('srcdoc')).toContain('https://t.test/3.gif')
    expect(localStorage.getItem('mamail.always-load-images')).toBe('yes')
    await click(row(2), 90)
    expect(frame().getAttribute('srcdoc')).toContain('Body 2')
    expect(frame().getAttribute('srcdoc')).not.toContain('t.test')
    await click(button('Load remote images'))
    expect(frame().getAttribute('srcdoc')).toContain('https://t.test/2.gif')
    await click(row(3), 90)
    await click(box)
    expect(frame().getAttribute('srcdoc')).not.toContain('t.test')
    expect(localStorage.getItem('mamail.always-load-images')).toBeNull()
  })

  it('never shows a late answer for a message that is no longer selected', async () => {
    const answers = new Map<number, () => void>()
    await render(api({
      getMessage: (id) => new Promise((resolve) => answers.set(id, () => resolve(ok(detail(id)))))
    }))
    await click(row(3), 90)
    await click(row(2), 90)
    await act(async () => answers.get(2)!())
    await act(async () => answers.get(3)!())
    expect(container.querySelector('.message h1')!.textContent).toBe('Subject 2')
  })

  it('shows plain text as text, with links that open outside the app', async () => {
    const openExternal = vi.fn(async () => ok(null))
    const text = '<img src=x onerror=evil()> https://a.test/x'
    await render(api({ openExternal, getMessage: async (id) => ok({ ...detail(id), html: null, text }) }))
    await click(row(3), 90)
    const body = container.querySelector('.plain-text')!
    expect(body.textContent).toBe(text)
    expect(body.querySelector('img')).toBeNull()
    await click(body.querySelector('a')!)
    expect(openExternal).toHaveBeenCalledWith('https://a.test/x')
  })

  it('intercepts links inside the frame and reports the real destination', () => {
    const doc = new DOMParser().parseFromString('<a href="https://real.test/"><b>https://bank.test</b></a>', 'text/html')
    const open = vi.fn()
    const hover = vi.fn()
    connectLinks(doc, new AbortController().signal, open, hover)
    const target = doc.querySelector('b')!
    target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    target.dispatchEvent(event)
    expect(hover).toHaveBeenCalledWith('https://real.test/')
    expect(open).toHaveBeenCalledWith('https://real.test/')
    expect(event.defaultPrevented).toBe(true)
  })
})

describe('list', () => {
  const press = async (key: string) => {
    await act(async () => {
      container.querySelector('[role=listbox]')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    })
  }
  const selected = () => container.querySelector('[aria-selected=true]')?.id

  it('moves with arrows and j/k and stops at the ends', async () => {
    await render(api())
    await press('ArrowDown')
    expect(selected()).toBe('message-3')
    await press('j')
    await press('j')
    await press('j')
    expect(selected()).toBe('message-1')
    await press('k')
    expect(selected()).toBe('message-2')
  })

  it('keeps the selection when new mail arrives', async () => {
    await render(api())
    await click(row(2), 90)
    messages = [summary(4), ...messages]
    await act(async () => emit({ type: 'messages-changed', accountId: 1 }))
    await settle()
    expect(row(4)).not.toBeNull()
    expect(selected()).toBe('message-2')
    expect(container.querySelector('.message h1')!.textContent).toBe('Subject 2')
  })

  it('keeps the visible rows in place when new mail arrives above them', async () => {
    messages = Array.from({ length: 200 }, (_, index) => summary(200 - index))
    await render(api())
    const list = container.querySelector('[role=listbox]')!
    await act(async () => {
      list.scrollTop = 84 * 50 + 10
      list.dispatchEvent(new Event('scroll'))
    })
    messages = [summary(202), summary(201), ...messages]
    await act(async () => emit({ type: 'messages-changed', accountId: 1 }))
    await settle()
    expect(list.scrollTop).toBe(84 * 52 + 10)
  })

  it('renders only the rows near the viewport', async () => {
    messages = Array.from({ length: 5000 }, (_, index) => summary(5000 - index))
    await render(api())
    expect(all('[role=option]').length).toBeLessThan(40)
  })
})

describe('accounts', () => {
  const openDialog = async (value: MamailApi) => {
    await render(value)
    await click(button('Add account'))
    await type(container.querySelector('input[type=email]')!, 'me@a.test')
    await submit()
  }
  const password = () => container.querySelector<HTMLInputElement>('input[type=password]')

  it('welcomes people without accounts', async () => {
    await render(api({ listAccounts: async () => ok([]) }))
    expect(container.textContent).toContain('Welcome to Mamail')
  })

  it('prefills settings, shows the hint and clears the password after a failed attempt', async () => {
    const addAccount = vi.fn(async (_input: AddAccountInput): Promise<Result<Account>> => ({ ok: false, error: 'AUTHENTICATIONFAILED' }))
    await openDialog(api({ addAccount }))
    expect(container.textContent).toContain('Create an app password.')
    expect(container.querySelector('details')!.open).toBe(false)
    await type(password()!, 'secret')
    await submit()
    expect(addAccount.mock.calls[0]![0]).toMatchObject({ password: 'secret', username: 'me@a.test', imap: discovered.imap, smtp: null })
    expect(password()!.value).toBe('')
    expect(container.querySelector('.form-error')!.textContent).toContain('did not accept')
  })

  it('opens the server settings when nothing was found', async () => {
    await openDialog(api({ discoverSettings: async () => ok({ ...discovered, imap: null }) }))
    expect(container.querySelector('details')!.open).toBe(true)
  })

  it('offers no password form for unsupported providers', async () => {
    await openDialog(api({ discoverSettings: async () => ok({ ...discovered, supported: false }) }))
    expect(password()).toBeNull()
    expect(container.textContent).toContain('not supported yet')
  })

  it('confirms removal and says that server mail is safe', async () => {
    const removeAccount = vi.fn(async () => ok(null))
    await render(api({ removeAccount }))
    await click(container.querySelector('.account')!)
    await click(button('Remove account…'))
    expect(container.querySelector('dialog')!.textContent).toContain('Mail on the server is not affected')
    expect(removeAccount).not.toHaveBeenCalled()
    await click(all('dialog button').at(-1))
    expect(removeAccount).toHaveBeenCalledWith(1)
    expect(container.querySelector('dialog')).toBeNull()
  })

  it('explains a failed sign-in and updates the password in place', async () => {
    const updatePassword = vi.fn(async (): Promise<Result<Account>> => ({ ok: false, error: 'AUTHENTICATIONFAILED' }))
    await render(api({ updatePassword, listAccounts: async () => ok([{ ...account, status: 'auth-error' as const }]) }))
    expect(container.querySelector('.problem')!.textContent).toContain('sign-in failed')
    await click(button('Update password'))
    await type(password()!, 'wrong')
    await submit()
    expect(password()!.value).toBe('')
    expect(document.activeElement).toBe(password())
    expect(container.querySelector('.form-error')!.textContent).toContain('did not accept')
    updatePassword.mockResolvedValueOnce(ok(account))
    await type(password()!, 'right')
    await submit()
    expect(updatePassword).toHaveBeenLastCalledWith({ accountId: 1, password: 'right' })
    expect(container.querySelector('dialog')).toBeNull()
  })

  describe('Microsoft', () => {
    const microsoft: DiscoveredSettings = {
      provider: 'outlook', signIn: 'microsoft', imap: null, smtp: null, supported: true, hint: null, helpUrl: null
    }
    const discoverSettings = async () => ok(microsoft)
    const dialog = () => container.querySelector('dialog')
    const waiting = () => {
      let finish!: (result: Result<MicrosoftSignInResult>) => void
      const signInWithMicrosoft = vi.fn(
        (_input: MicrosoftSignInInput) => new Promise<Result<MicrosoftSignInResult>>((resolve) => (finish = resolve))
      )
      return { signInWithMicrosoft, finish: (result: Result<MicrosoftSignInResult>) => act(async () => finish(result)) }
    }

    it('says plainly when it is not set up', async () => {
      const signInWithMicrosoft = vi.fn()
      await openDialog(api({ signInWithMicrosoft, discoverSettings: async () => ok({ ...microsoft, supported: false }) }))
      expect(dialog()!.textContent).toContain('Microsoft sign-in is not set up yet')
      expect(button('Sign in with Microsoft')).toBeUndefined()
      expect(password()).toBeNull()
    })

    it('waits for the browser without asking for a password, then closes', async () => {
      const { signInWithMicrosoft, finish } = waiting()
      await openDialog(api({ discoverSettings, signInWithMicrosoft }))
      expect(password()).toBeNull()
      await click(button('Sign in with Microsoft'))
      expect(signInWithMicrosoft).toHaveBeenCalledWith({ email: 'me@a.test', label: '', chooseAccount: false })
      expect(container.querySelector('.waiting')!.getAttribute('role')).toBe('status')
      expect(document.activeElement!.textContent).toBe('Cancel')
      await finish(ok({ status: 'done', account }))
      expect(dialog()).toBeNull()
    })

    it('cancels from the button and when the dialog closes, and ignores late answers', async () => {
      const { signInWithMicrosoft, finish } = waiting()
      const cancelMicrosoftSignIn = vi.fn(async () => ok(null))
      await openDialog(api({ discoverSettings, signInWithMicrosoft, cancelMicrosoftSignIn }))
      await click(button('Sign in with Microsoft'))
      await click(all('dialog button').find((item) => item.textContent === 'Cancel'))
      expect(cancelMicrosoftSignIn).toHaveBeenCalledTimes(1)
      await finish({ ok: false, error: 'late' })
      expect(container.querySelector('.form-error')).toBeNull()

      await click(button('Sign in with Microsoft'))
      await act(async () => void dialog()!.dispatchEvent(new Event('cancel', { cancelable: true })))
      expect(dialog()).toBeNull()
      expect(cancelMicrosoftSignIn).toHaveBeenCalledTimes(2)
    })

    it('asks before adding a mailbox with another address', async () => {
      const { signInWithMicrosoft, finish } = waiting()
      const confirmMicrosoftSignIn = vi.fn(async () => ok({ status: 'done' as const, account }))
      await openDialog(api({ discoverSettings, signInWithMicrosoft, confirmMicrosoftSignIn }))
      await click(button('Sign in with Microsoft'))
      await finish(ok({ status: 'different-address', signedInAs: 'other@a.test', mailbox: 'other@a.test' }))
      expect(dialog()!.textContent).toMatch(/entered me@a\.test, but signed in to Microsoft as other@a\.test/)
      expect(confirmMicrosoftSignIn).not.toHaveBeenCalled()
      expect(document.activeElement!.textContent).toBe('Use another account')
      await click(button('Use another account'))
      expect(signInWithMicrosoft).toHaveBeenLastCalledWith(expect.objectContaining({ chooseAccount: true }))
      await finish(ok({ status: 'different-address', signedInAs: 'other@a.test', mailbox: 'other@a.test' }))
      await click(button('Add this mailbox'))
      expect(confirmMicrosoftSignIn).toHaveBeenCalledTimes(1)
      expect(dialog()).toBeNull()
    })

    it('signs in again from the banner and explains a wrong account', async () => {
      const signInAgain = vi.fn(async (): Promise<Result<MicrosoftSignInResult>> =>
        ok({ status: 'wrong-account', signedInAs: 'other@a.test' }))
      const broken: Account = { ...account, signIn: 'microsoft', provider: 'outlook', status: 'auth-error' }
      await render(api({ signInAgain, listAccounts: async () => ok([broken]) }))
      await click(button('Sign in again'))
      await click(button('Sign in with Microsoft'))
      expect(signInAgain).toHaveBeenCalledWith({ accountId: 1, chooseAccount: false })
      expect(dialog()!.textContent).toContain('Nothing was changed')
      signInAgain.mockResolvedValueOnce(ok({ status: 'done', account }))
      await click(button('Use another account'))
      expect(signInAgain).toHaveBeenLastCalledWith({ accountId: 1, chooseAccount: true })
      expect(dialog()).toBeNull()
    })
  })
})
