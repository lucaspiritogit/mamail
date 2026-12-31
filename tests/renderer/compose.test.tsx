// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LEAVE_EVENT, type Account, type Draft, type EmailAddress, type MamailApi, type MessageDetail, type Result, type SaveDraftInput
} from '@shared/types'
import { App } from '../../src/renderer/src/App'
import { WebGate } from '../../src/renderer/src/components/WebGate'
import { SUGGEST_AFTER } from '../../src/renderer/src/components/RecipientField'
import { blockFileDrops } from '../../src/renderer/src/lib/fileDrop'
import type { WebSession } from '../../src/renderer/src/lib/httpApi'
import { SAVE_AFTER } from '../../src/renderer/src/lib/draftEditor'
import { commandFor } from '../../src/renderer/src/lib/shortcuts'
import { account, detail, draft, fail, folders, mount, ok, summary, type Page } from './harness'

let page: Page
let drafts: Draft[]
beforeEach(() => {
  page = mount()
  drafts = []
  localStorage.clear()
})
afterEach(async () => {
  await page.close()
  vi.unstubAllGlobals()
})

/** Keeps drafts like the engine. Nothing leaves the queue until a test says so. */
function server(change: Partial<MamailApi> = {}) {
  const owner = page
  const set = (id: number, value: Partial<Draft>): Result<Draft> => {
    // A draft of an earlier test may still be saving itself.
    if (page !== owner) return fail('This test is over.')
    drafts = drafts.map((item) => (item.id === id ? { ...item, ...value } : item))
    const found = drafts.find((item) => item.id === id)
    return found ? ok(found) : fail('This draft is gone.')
  }
  let nextId = 50
  const fakes = {
    createDraft: vi.fn<MamailApi['createDraft']>(async (input) => {
      const isNew = input.kind === 'new'
      const created = draft({
        id: nextId++, kind: input.kind,
        ...(isNew ? { accountId: input.accountId } : { to: 's@a.test', subject: 'Re: Subject', text: '\n\n> attached' })
      })
      drafts = [created, ...drafts]
      return ok(created)
    }),
    saveDraft: vi.fn<MamailApi['saveDraft']>(async ({ id, ...fields }: SaveDraftInput) => set(id, fields)),
    discardDraft: vi.fn<MamailApi['discardDraft']>(async (id) => {
      drafts = drafts.filter((item) => item.id !== id)
      return ok(null)
    }),
    sendDraft: vi.fn<MamailApi['sendDraft']>(async (id) => set(id, { status: 'queued', sendAt: Date.now() + 10_000, error: null })),
    cancelSend: vi.fn<MamailApi['cancelSend']>(async (id) => set(id, { status: 'editing', sendAt: null })),
    openExternal: vi.fn<MamailApi['openExternal']>(async () => ok(null))
  }
  const api = page.api({
    listMessages: async () => ok({ messages: [summary(2), summary(1)], next: null }),
    listDrafts: async () => ok(drafts), ...fakes, ...change
  })
  return { ...fakes, api, set }
}
const field = (label: string) =>
  page.all('.compose-row').find((row) => row.querySelector('label')!.textContent === label)
    ?.querySelector<HTMLInputElement & HTMLSelectElement>('input, select')
const text = () => page.container.querySelector<HTMLTextAreaElement>('.compose-text')
const question = () => page.container.querySelector('[role=alertdialog]')
const bars = () => page.all('.undo-bar').map((bar) => bar.querySelector('span')!.textContent)
const draftsEntry = () => page.all('.sidebar button').find((item) => item.textContent!.includes('Drafts'))
const key = (value: string, init: KeyboardEventInit = {}) => page.press(value, init, document.activeElement ?? document.body)
const ctrlEnter = (init: KeyboardEventInit = {}) => key('Enter', { ctrlKey: true, ...init })
const write = async (to = 'x@a.test', subject = 'Hello', body = 'A mail') => {
  await page.click(page.button('Write'))
  await page.type(field('To')!, to)
  await page.type(field('Subject')!, subject)
  await page.type(text(), body)
}

describe('opening', () => {
  it('writes a new mail from the open folder and starts at the recipient', async () => {
    const other: Account = { ...account, id: 2, label: 'Studio', email: 'studio@a.test' }
    const { api, createDraft } = server({
      listAccounts: async () => ok([account, other]),
      listFolders: async () => ok([...folders, { ...folders[0]!, id: 9, accountId: 2, name: 'Studio inbox' }])
    })
    await page.render(api, <App />)
    await page.click(page.all('.account')[1])
    await page.click(page.button('Studio inbox'))
    await page.click(page.button('Write'))
    expect(createDraft).toHaveBeenCalledWith({ kind: 'new', accountId: 2 })
    expect(document.activeElement).toBe(field('To'))
    expect(field('From')!.selectedOptions[0]!.textContent).toBe('Studio (studio@a.test)')
  })

  it('hides From with one account, and Cc and Bcc until they are wanted', async () => {
    await page.render(server().api, <App />)
    await page.click(page.button('Write'))
    expect(field('From')).toBeUndefined()
    expect(field('Cc')).toBeUndefined()
    await page.click(page.button('Add Cc and Bcc'))
    expect(field('Bcc')).toBeDefined()
  })

  it('answers with r, a and f, and opens only one draft for a double click', async () => {
    const { api, createDraft } = server()
    await page.render(api, <App />)
    await page.click(page.row(2), {}, 90)
    expect(page.button('Reply all')).toBeUndefined()
    const reply = page.button('Reply')!
    await act(async () => {
      reply.click()
      reply.click()
    })
    await page.settle()
    expect(createDraft.mock.calls).toEqual([[{ kind: 'reply', messageId: 2 }]])
    expect(document.activeElement).toBe(text())
    expect(text()!.selectionStart).toBe(0)
    await page.click(page.button('Close, and keep the draft'))
    expect(page.container.querySelector('.message h1')!.textContent).toBe('Subject 2')
    expect(document.activeElement).toBe(page.container.querySelector('.reading'))
    await key('f')
    expect(createDraft).toHaveBeenLastCalledWith({ kind: 'forward', messageId: 2 })
    expect(document.activeElement).toBe(field('To'))
  })

  it('offers to reply to all when there are others', async () => {
    const message: MessageDetail = { ...detail(2), to: [{ name: '', address: 'me@a.test' }, { name: '', address: 'leo@a.test' }] }
    const { api, createDraft } = server({ getMessage: async () => ok(message) })
    await page.render(api, <App />)
    await page.click(page.row(2), {}, 90)
    expect(page.button('Reply all')).toBeDefined()
    await key('a')
    expect(createDraft).toHaveBeenCalledWith({ kind: 'reply-all', messageId: 2 })
  })

  it('knows the keys, but never while someone types', () => {
    const command = (value: string, target: Element, init: KeyboardEventInit = {}) => {
      let found: unknown
      document.addEventListener('keydown', (event) => (found = commandFor(event)), { once: true })
      target.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, ...init }))
      return found
    }
    const box = document.body.appendChild(document.createElement('div'))
    box.innerHTML = '<input><textarea></textarea><select></select>'
    const expected = { c: 'compose', r: 'reply', a: 'reply-all', f: 'forward' }
    for (const [value, name] of Object.entries(expected)) {
      expect(command(value, document.body)).toBe(name)
      expect(command(value, document.body, { ctrlKey: true })).toBeNull()
      for (const element of box.children) expect(command(value, element)).toBeNull()
    }
    box.remove()
  })

  it('does not change the message behind the composer', async () => {
    const applyAction = vi.fn<MamailApi['applyAction']>(async () => ok({ activityId: 1, changed: 1, failed: [] }))
    await page.render(server({ applyAction }).api, <App />)
    await page.click(page.row(2), {}, 90)
    await page.click(page.button('Reply'))
    await page.press('e')
    await page.press('#')
    expect(applyAction).not.toHaveBeenCalled()
    expect(text()).not.toBeNull()
  })

  it('fills in a mailto link, without its bcc, and leaves web links alone', async () => {
    const link = 'mailto:ana@a.test?cc=leo@a.test&bcc=spy@a.test&subject=Hi&body=Hello'
    const html = `<a href="${link}">write</a>`
    const body: MessageDetail = { ...detail(2), html: null, text: 'ana@a.test https://a.test/' }
    const { api, createDraft, openExternal } = server({ getMessage: async () => ok(body) })
    await page.render(api, <App />)
    await page.click(page.row(2), {}, 90)
    const [mail, web] = page.all('.plain-text a')
    await page.click(web)
    expect(openExternal.mock.calls).toEqual([['https://a.test/']])
    mail!.setAttribute('href', html)
    await page.click(mail)
    expect(openExternal).toHaveBeenCalledTimes(1)
    expect(createDraft).toHaveBeenCalledWith({ kind: 'new', accountId: 1 })
    expect(field('To')!.value).toBe('ana@a.test')
    expect(document.activeElement).toBe(text())
  })
})

describe('keeping the text', () => {
  it('is not overwritten by events of the server', async () => {
    const { api } = server()
    await page.render(api, <App />)
    await write()
    await page.emit({ type: 'drafts-changed' })
    await page.emit({ type: 'accounts-changed' })
    await page.settle()
    expect(text()!.value).toBe('A mail')
    expect(field('Subject')!.value).toBe('Hello')
  })

  it('saves before another message opens', async () => {
    const { api, saveDraft } = server()
    await page.render(api, <App />)
    await write()
    expect(saveDraft).not.toHaveBeenCalled()
    await page.click(page.row(1), {}, 90)
    expect(saveDraft).toHaveBeenCalledTimes(1)
    expect(drafts[0]).toMatchObject({ to: 'x@a.test', subject: 'Hello', text: 'A mail' })
    expect(page.container.querySelector('.message h1')!.textContent).toBe('Subject 1')
  })

  it('stays open when saving fails, and closes only when the user says so', async () => {
    const { api } = server({ saveDraft: async () => fail('The disk is full.') })
    await page.render(api, <App />)
    await write()
    await page.click(page.row(1), {}, 90)
    expect(text()!.value).toBe('A mail')
    expect(page.container.querySelector('.compose-note[role=alert]')!.textContent).toMatch(/not saved.*The disk is full/)
    await page.click(page.button('Close without saving'))
    expect(text()).toBeNull()
  })

  it('opens the saved text, not an older one from the list', async () => {
    drafts = [draft({ to: 'x@a.test', text: 'old' })]
    const { api, set } = server()
    await page.render(api, <App />)
    await page.click(draftsEntry())
    set(50, { text: 'new' })
    await page.click(page.container.querySelector('.draft .row'))
    expect(text()!.value).toBe('new')
  })

  it('leaves no empty draft behind', async () => {
    const { api } = server()
    await page.render(api, <App />)
    await page.click(page.button('Write'))
    await page.click(page.button('Close, and keep the draft'))
    expect(drafts).toEqual([])
    expect(draftsEntry()).toBeUndefined()
  })

  it('does not log out of the web client while the draft cannot be saved', async () => {
    const logout = vi.fn(async () => ok(null))
    let signedOut = () => {}
    const session: WebSession = {
      check: async () => ok('ready'), setup: async () => ok(null), login: async () => ok(null), logout,
      onSignedOut: (listener) => ((signedOut = listener), () => {}), onConnection: () => () => {}
    }
    const { api, saveDraft } = server()
    await page.render(api, <WebGate session={session}><App /></WebGate>)
    await write()
    saveDraft.mockResolvedValue(fail('Logged out.'))
    await page.click(page.button('[×]Log out'))
    expect(logout).not.toHaveBeenCalled()
    expect(page.container.querySelector('.log-out-error')!.textContent).toContain('could not be saved')
    // A login that ends by itself covers the text, and the next login saves it.
    await act(async () => signedOut())
    expect(text()!.value).toBe('A mail')
    saveDraft.mockImplementation(async (input) => ok(draft(input)))
    saveDraft.mockClear()
    await page.emit({ type: 'accounts-changed' })
    expect(saveDraft).toHaveBeenCalledWith(expect.objectContaining({ text: 'A mail' }))
    await page.click(page.button('[×]Log out'))
    expect(logout).toHaveBeenCalledTimes(1)
  })
})

describe('sending', () => {
  it('sends once for a double click and for a held Ctrl+Enter', async () => {
    const { api, sendDraft, saveDraft } = server()
    await page.render(api, <App />)
    await write()
    const send = page.button('Send')!
    await act(async () => {
      send.click()
      send.click()
    })
    await ctrlEnter({ repeat: true })
    await page.settle()
    expect(saveDraft).toHaveBeenCalledTimes(1)
    expect(sendDraft.mock.calls).toEqual([[50]])
    expect(text()).toBeNull()
    expect(bars()).toEqual([expect.stringMatching(/^Sending in \d+ s$/)])
    expect(draftsEntry()).toBeUndefined()
  })

  it('takes a mail back exactly as it was', async () => {
    const { api, cancelSend } = server()
    await page.render(api, <App />)
    await write('"Weber, Jonas" <j@a.test>')
    await page.click(page.button('Add Cc and Bcc'))
    await page.type(field('Bcc')!, 'b@a.test')
    text()!.focus()
    await ctrlEnter()
    await page.click(page.button('Undo'))
    expect(cancelSend).toHaveBeenCalledWith(50)
    expect([field('To')!.value, field('Bcc')!.value, field('Subject')!.value, text()!.value]).toEqual([
      '"Weber, Jonas" <j@a.test>', 'b@a.test', 'Hello', 'A mail'
    ])
    expect(bars()).toEqual([])
  })

  it('stops a mail with z, next to the undo for messages', async () => {
    const { api, cancelSend } = server()
    const undoAction = vi.fn<MamailApi['undoAction']>(async () => ok({ activityId: null, changed: 1, failed: [] }))
    await page.render({ ...api, undoAction }, <App />)
    await write()
    await page.click(page.button('Send'))
    await page.click(page.row(2), {}, 90)
    await page.press('s')
    expect(bars()).toEqual(['Starred', expect.stringContaining('Sending in')])
    await page.press('z')
    expect(undoAction).toHaveBeenCalledTimes(1)
    expect(cancelSend).not.toHaveBeenCalled()
    await page.press('z')
    expect(cancelSend).toHaveBeenCalledTimes(1)
  })

  it('says when it was too late', async () => {
    const { api } = server({ cancelSend: async () => fail('It is already on its way.') })
    await page.render(api, <App />)
    await write()
    await page.click(page.button('Send'))
    await page.click(page.button('Undo'))
    expect(text()).toBeNull()
    expect(bars()[0]).toBe('This mail could not be stopped. It is already on its way.')
  })

  it('says when the mail is sent, with what went wrong afterwards', async () => {
    const { api } = server()
    await page.render(api, <App />)
    await write()
    await page.click(page.button('Send'))
    drafts = []
    await page.emit({ type: 'mail-sent', draftId: 50, accountId: 1, subject: 'Hello\u202e', warning: 'No copy was saved.' })
    await page.settle()
    expect(bars()).toEqual(['Sent: Hello. No copy was saved.'])
    await page.click(page.button('Dismiss'))
    expect(bars()).toEqual([])
  })

  it('brings a failed mail back without taking the focus', async () => {
    const { api, set } = server()
    await page.render(api, <App />)
    await write()
    await page.click(page.button('Send'))
    const search = page.container.querySelector<HTMLInputElement>('input[aria-label="Search mail"]')!
    search.focus()
    set(50, { status: 'editing', sendAt: null, error: 'The mailbox does not exist.' })
    await page.emit({ type: 'drafts-changed' })
    await page.settle()
    expect(text()!.value).toBe('A mail')
    expect(page.container.querySelector('.compose-note[role=alert]')!.textContent).toBe('This mail was not sent. The mailbox does not exist.')
    expect(document.activeElement).toBe(search)
  })

  it('leaves the mail that is being read alone and offers the failed one', async () => {
    const { api, set } = server()
    await page.render(api, <App />)
    await write()
    await page.click(page.button('Send'))
    await page.click(page.row(2), {}, 90)
    set(50, { status: 'editing', sendAt: null, error: 'No such mailbox.' })
    await page.emit({ type: 'drafts-changed' })
    await page.settle()
    expect(text()).toBeNull()
    expect(bars()).toEqual(['“Hello” was not sent. No such mailbox.'])
    expect(draftsEntry()!.querySelector('.attention')).not.toBeNull()
    await page.click(page.button('Open draft'))
    expect(text()!.value).toBe('A mail')
    expect(bars()).toEqual([])
  })

  it('sends an unconfirmed mail again only after a question', async () => {
    drafts = [draft({ to: 'x@a.test', subject: 'Hello', text: 'A mail', status: 'unconfirmed', error: 'Look in your Sent folder.' })]
    const { api, sendDraft } = server()
    await page.render(api, <App />)
    await page.click(draftsEntry())
    expect(page.container.querySelector('.draft-problem')!.textContent).toContain('May have been sent')
    await page.click(page.container.querySelector('.draft .row'))
    expect(page.container.querySelector('.compose-note')!.textContent).toMatch(/may have been sent.*Look in your Sent folder/)
    await ctrlEnter()
    expect(question()!.textContent).toContain('it could arrive twice')
    expect(document.activeElement!.textContent).toBe('Keep editing')
    await ctrlEnter()
    await ctrlEnter({ repeat: true })
    expect(sendDraft).not.toHaveBeenCalled()
    await page.click(page.button('Send again'))
    expect(sendDraft).toHaveBeenCalledTimes(1)
  })

  it('closes when the answer got lost but the mail is on its way', async () => {
    const { api, set } = server({ sendDraft: async () => fail('No connection.') })
    await page.render(api, <App />)
    await write()
    await page.click(page.button('Send'))
    expect(text()).not.toBeNull()
    set(50, { status: 'queued', sendAt: Date.now() + 9000 })
    await page.emit({ type: 'drafts-changed' })
    await page.settle()
    expect(text()).toBeNull()
    expect(bars()[0]).toContain('Sending in')
  })
})

describe('questions before sending', () => {
  it('asks once about everything that is missing', async () => {
    const { api, sendDraft } = server()
    await page.render(api, <App />)
    await write('x@a.test', '', 'Te adjunto el plan')
    await page.click(page.button('Send'))
    expect(question()!.textContent).toMatch(/subject is empty.*mentions an attachment.*Send anyway\?/)
    await page.click(page.button('Keep editing'))
    expect(question()).toBeNull()
    expect(document.activeElement).toBe(field('Subject'))
    expect(sendDraft).not.toHaveBeenCalled()
    await page.click(page.button('Send'))
    await page.click(page.button('Send anyway'))
    expect(sendDraft).toHaveBeenCalledTimes(1)
  })

  it('does not ask because of quoted words', async () => {
    const { api, sendDraft } = server()
    await page.render(api, <App />)
    await page.click(page.row(2), {}, 90)
    await page.click(page.button('Reply'))
    await page.click(page.button('Send'))
    expect(question()).toBeNull()
    expect(sendDraft).toHaveBeenCalledTimes(1)
  })

  it('needs a recipient', async () => {
    const { api, sendDraft } = server()
    await page.render(api, <App />)
    await write(' , ')
    await page.click(page.button('Send'))
    expect(sendDraft).not.toHaveBeenCalled()
    expect(page.container.querySelector('.compose-note')!.textContent).toBe('Add at least one recipient.')
    expect(document.activeElement).toBe(field('To'))
  })

  it('discards after a question, and an untouched draft at once', async () => {
    const { api, discardDraft } = server()
    await page.render(api, <App />)
    await write()
    await page.click(page.button('Discard'))
    expect(question()!.textContent).toContain('deleted for good')
    expect(discardDraft).not.toHaveBeenCalled()
    await page.press('Escape', {}, document.activeElement!)
    expect(question()).toBeNull()
    await page.click(page.button('Discard'))
    await page.click(page.button('Discard draft'))
    expect(discardDraft).toHaveBeenCalledTimes(1)
    expect(text()).toBeNull()
    await page.click(page.button('Write'))
    await page.click(page.button('Discard'))
    expect(question()).toBeNull()
    expect(drafts).toEqual([])
  })
})

describe('suggestions', () => {
  const marta: EmailAddress = { name: 'Oliveira, Marta', address: 'marta@a.test' }
  const options = () => page.all('.suggestions [role=option]').map((item) => item.textContent)
  const answers = new Map<string, (people: EmailAddress[]) => Promise<void>>()
  const suggestRecipients = vi.fn<MamailApi['suggestRecipients']>((query) => new Promise((resolve) => {
    answers.set(query, (people) => act(async () => resolve(ok(people))))
  }))
  const typeTo = async (value: string) => {
    await page.type(field('To')!, value)
    await page.settle(SUGGEST_AFTER + 30)
  }
  beforeEach(async () => {
    suggestRecipients.mockClear()
    await page.render(server({ suggestRecipients }).api, <App />)
    await page.click(page.button('Write'))
  })

  it('completes the entry at the caret and quotes a name with a comma', async () => {
    await typeTo('"Weber, Jonas" <j@a.test>, mar')
    expect(suggestRecipients.mock.calls).toEqual([['mar']])
    await answers.get('mar')!([marta, { name: 'Mark', address: 'mark@a.test' }])
    expect(field('To')!.getAttribute('aria-expanded')).toBe('true')
    await key('ArrowDown')
    const active = document.getElementById(field('To')!.getAttribute('aria-activedescendant')!)!
    expect(active.textContent).toBe('Oliveira, Martamarta@a.test')
    expect(active.getAttribute('aria-selected')).toBe('true')
    await key('Enter')
    expect(field('To')!.value).toBe('"Weber, Jonas" <j@a.test>, "Oliveira, Marta" <marta@a.test>, ')
    expect(options()).toEqual([])
  })

  it('ignores answers to older text', async () => {
    await typeTo('ma')
    await typeTo('mar')
    await answers.get('mar')!([marta])
    await answers.get('ma')!([{ name: 'Old', address: 'old@a.test' }])
    expect(options()).toEqual(['Oliveira, Martamarta@a.test'])
    await page.type(field('To')!, 'marta@a.test, ')
    expect(options()).toEqual([])
  })

  it('never replaces a complete address by itself', async () => {
    await typeTo('mar@a.test')
    await answers.get('mar@a.test')!([marta])
    await key('Enter')
    expect(field('To')!.value).toBe('mar@a.test')
  })

  it('shows names as text and always with the address, and closes with Escape', async () => {
    await typeTo('x')
    await answers.get('x')!([{ name: '<img src=x>\u202e', address: 'x@a.test' }, { name: 'Broken', address: 'a, b@c' }])
    expect(options()).toEqual(['<img src=x>x@a.test'])
    expect(page.container.querySelector('.suggestions img')).toBeNull()
    await key('Escape')
    expect(options()).toEqual([])
    expect(field('To')!.value).toBe('x')
  })
})

describe('files', () => {
  const transfer = (files: File[], types = ['Files']) => ({ files, types, dropEffect: '' })
  const fire = (target: Element, type: string, data: object) =>
    act(async () => {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.assign(event, type === 'paste' ? { clipboardData: data } : { dataTransfer: data })
      target.dispatchEvent(event)
      return void Object.assign(data, { prevented: event.defaultPrevented })
    })
  const names = () => page.all('.compose-files .attachment-name').map((item) => item.textContent)
  const addDraftAttachment = vi.fn<MamailApi['addDraftAttachment']>()

  beforeEach(async () => {
    addDraftAttachment.mockReset()
    let attachments: Draft['attachments'] = []
    addDraftAttachment.mockImplementation(async ({ filename, mimeType }) => {
      attachments = [...attachments, { id: attachments.length + 1, filename, mimeType, size: 1 }]
      return ok(draft({ attachments }))
    })
    await page.render(server({ addDraftAttachment, removeDraftAttachment: async () => ok(draft()) }).api, <App />)
    await page.click(page.button('Write'))
  })

  it('attaches dropped and pasted files, and removes them', async () => {
    await fire(text()!, 'drop', transfer([new File(['a'], 'a\u202etxt.exe')]))
    await vi.waitFor(() => expect(addDraftAttachment).toHaveBeenCalledTimes(1))
    await fire(text()!, 'paste', transfer([new File(['b'], 'image.png')]))
    await vi.waitFor(() => expect(addDraftAttachment).toHaveBeenCalledTimes(2))
    await page.settle()
    expect(names()).toEqual(['a txt.exe', 'image.png'])
    await page.click(page.button('Remove image.png'))
    expect(names()).toEqual([])
  })

  it('pastes the text of office programs, not its picture', async () => {
    const data = transfer([new File(['b'], 'image.png')], ['text/plain', 'text/html', 'Files'])
    await fire(text()!, 'paste', data)
    expect(data).toMatchObject({ prevented: false })
    expect(addDraftAttachment).not.toHaveBeenCalled()
  })

  it('ignores a file dropped anywhere else, but not dragged text', async () => {
    blockFileDrops()
    const elsewhere = page.container.querySelector('.sidebar')!
    const file = transfer([new File(['a'], 'a.txt')])
    await fire(elsewhere, 'drop', file)
    expect(file).toMatchObject({ prevented: true })
    const words = transfer([], ['text/plain'])
    await fire(elsewhere, 'dragover', words)
    expect(words).toMatchObject({ prevented: false })
    expect(addDraftAttachment).not.toHaveBeenCalled()
  })
})

describe('accounts that cannot send', () => {
  const outlook: Account = { ...account, id: 2, label: 'Outlook', email: 'o@a.test', provider: 'outlook', signIn: 'microsoft', smtp: null, sending: 'sign-in-again' }
  const club: Account = { ...account, id: 3, label: 'Club', email: 'c@a.test', smtp: null, sending: 'no-server' }
  const choose = async (id: number) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(field('From')!, String(id))
      field('From')!.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  it('say why, and lead to the way to fix it', async () => {
    const { api, sendDraft } = server({ listAccounts: async () => ok([account, { ...account, id: 4, label: 'Two' }, outlook, club]) })
    await page.render(api, <App />)
    await write()
    await choose(2)
    expect(page.container.querySelector('.compose-note')!.textContent).toContain('Microsoft has not allowed Mamail to send')
    await page.click(page.button('Send'))
    expect(sendDraft).not.toHaveBeenCalled()
    await page.click(page.button('Sign in again'))
    expect(page.container.querySelector('dialog')!.textContent).toContain('Microsoft now has to allow sending, too.')
    await page.click(page.button('Cancel'))
    await choose(3)
    await page.click(page.button('Set up sending'))
    expect(page.container.querySelector('dialog')!.textContent).toContain('does not know the server')
    expect(text()!.value).toBe('A mail')
  })

  it('save the name and the server', async () => {
    const updateSending = vi.fn<MamailApi['updateSending']>(async () => ok(club))
    updateSending.mockResolvedValueOnce(fail('ENOTFOUND'))
    await page.render(server({ listAccounts: async () => ok([club]), updateSending }).api, <App />)
    await page.click(page.container.querySelector('.account'))
    await page.click(page.button('→Set up sending…'))
    const inputs = page.all<HTMLInputElement>('dialog input')
    await page.type(inputs[0]!, ' Ana ')
    await page.type(inputs[1]!, 'smtp.a.test')
    await page.submit()
    expect(updateSending).toHaveBeenCalledWith({ accountId: 3, senderName: 'Ana', smtp: { host: 'smtp.a.test', port: 465, secure: true } })
    expect(page.container.querySelector('.form-error')!.textContent).toContain('could not be found')
    await page.submit()
    expect(page.container.querySelector('dialog')).toBeNull()
  })

  it('ask for no server at Microsoft', async () => {
    const updateSending = vi.fn<MamailApi['updateSending']>(async () => ok(outlook))
    await page.render(server({ listAccounts: async () => ok([outlook]), updateSending }).api, <App />)
    await page.click(page.container.querySelector('.account'))
    await page.click(page.button('→Set up sending…'))
    expect(page.all('dialog input')).toHaveLength(1)
    await page.submit()
    expect(updateSending).toHaveBeenCalledWith({ accountId: 2, senderName: 'Me', smtp: null })
  })
})

describe('drafts', () => {
  it('are listed only when there are any, and are discarded after a question', async () => {
    drafts = [draft({ id: 7, to: 'x@a.test', subject: 'One' }), draft({ id: 8, updatedAt: 5 })]
    await page.render(server().api, <App />)
    expect(draftsEntry()!.querySelector('.count')!.textContent).toBe('2 drafts')
    await page.click(draftsEntry())
    expect(page.all('.draft .row-subject').map((item) => item.textContent)).toEqual(['One', '(No subject)'])
    expect(page.container.querySelector('.list-header')!.textContent).toContain('Only on this computer')
    // Nothing to lose in the empty one.
    await page.click(page.button('Discard draft: (No subject)'))
    expect(page.container.querySelector('dialog')).toBeNull()
    expect(drafts.map(({ id }) => id)).toEqual([7])
    await page.click(page.button('Discard draft: One'))
    expect(drafts).toHaveLength(1)
    await page.click(page.all('dialog button').at(-1))
    expect(drafts).toEqual([])
    expect(page.container.textContent).toContain('No drafts')
  })
})

describe('narrow windows', () => {
  const pane = () => page.container.querySelector<HTMLElement>('.layout')!.dataset.pane
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
  })

  it('show the composer alone, keep its focus and go back with the browser', async () => {
    await page.render(server().api, <App />)
    await write()
    expect(pane()).toBe('message')
    history.back()
    await page.settle(50)
    expect(pane()).toBe('list')
    expect(drafts[0]!.text).toBe('A mail')
    await page.click(page.button('Write'))
    expect(document.activeElement).toBe(field('To'))
    await page.click(page.button('Back, and keep the draft'), {}, 30)
    expect(pane()).toBe('list')
  })

  it('stay in the composer when going back would lose text', async () => {
    const { api, saveDraft } = server()
    await page.render(api, <App />)
    await write()
    saveDraft.mockResolvedValue(fail('No.'))
    history.back()
    await page.settle(50)
    expect(pane()).toBe('message')
    expect(text()!.value).toBe('A mail')
    saveDraft.mockImplementation(async (input) => ok(draft(input)))
    history.back()
    await page.settle(50)
    expect(pane()).toBe('list')
  })
})

it('saves by itself after a pause', async () => {
  const { api, saveDraft } = server()
  await page.render(api, <App />)
  await write()
  await vi.waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1), { timeout: SAVE_AFTER * 5 })
})

it('tells the desktop app whether the draft is safe before it closes', async () => {
  const leave = async (): Promise<boolean[]> => {
    const event = new CustomEvent<Promise<boolean>[]>(LEAVE_EVENT, { detail: [] })
    let answers: boolean[] = []
    await act(async () => {
      window.dispatchEvent(event)
      answers = await Promise.all(event.detail)
    })
    return answers
  }
  const { api, saveDraft } = server()
  await page.render(api, <App />)
  expect(await leave()).toEqual([])
  await write()
  expect(await leave()).toEqual([true])
  expect(drafts[0]!.text).toBe('A mail')
  saveDraft.mockImplementation(async () => fail('No space left.'))
  await page.type(text(), 'More')
  expect(await leave()).toEqual([false])
})
