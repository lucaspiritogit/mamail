// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionResult, ApplyActionInput, MamailApi, MessageSummary, Result } from '@shared/types'
import { App } from '../../src/renderer/src/App'
import { AutoRead, nextAfter } from '../../src/renderer/src/lib/mailActions'
import { MessageListController } from '../../src/renderer/src/lib/messageList'
import { visiblePane } from '../../src/renderer/src/lib/panes'
import { commandFor } from '../../src/renderer/src/lib/shortcuts'
import { account, fail, folders, mount, ok, summary, type Page } from './harness'

let page: Page
let messages: MessageSummary[]
beforeEach(() => {
  page = mount()
  messages = [5, 4, 3, 2, 1].map((id) => summary(id))
})
afterEach(async () => {
  await page.close()
  vi.useRealTimers()
})

/** A small mail server: changes stay, and ids in `refused` do not change. */
function server(change: Partial<MamailApi> = {}, refused: number[] = []) {
  let undo = messages
  const applyAction = vi.fn(async ({ messageIds, action }: ApplyActionInput): Promise<Result<ActionResult>> => {
    undo = messages
    const done = messageIds.filter((id) => !refused.includes(id))
    messages = messages
      .filter((message) => !(done.includes(message.id) && ['archive', 'trash', 'move'].includes(action.kind)))
      .map((message) => {
        if (!done.includes(message.id)) return message
        if (action.kind === 'mark-read' || action.kind === 'mark-unread') return { ...message, seen: action.kind === 'mark-read' }
        return { ...message, flagged: action.kind === 'star' }
      })
    return ok({
      activityId: done.length ? 7 : null, changed: done.length,
      failed: messageIds.filter((id) => refused.includes(id)).map((messageId) => ({ messageId, error: 'The server refused.' }))
    })
  })
  const undoAction = vi.fn(async (): Promise<Result<ActionResult>> => {
    const changed = messages.length
    messages = undo
    return ok({ activityId: null, changed, failed: [] })
  })
  const api = page.api({ listMessages: async () => ok({ messages, next: null }), applyAction, undoAction, ...change })
  return { applyAction, undoAction, api }
}
const heading = () => page.container.querySelector('.message h1')?.textContent
const checkedRows = () => page.all('[aria-checked=true]').map((item) => item.id)
const problem = () => page.container.querySelector('.problem')?.textContent
const undoBar = () => page.container.querySelector('.undo-bar > span')?.textContent
const isUnread = (id: number) => page.row(id)!.classList.contains('unread')

describe('actions', () => {
  it('archives the open message at once, opens the next one and offers undo', async () => {
    let answer!: () => void
    const { api, applyAction, undoAction } = server()
    const slow = { ...api, applyAction: vi.fn(async (input: ApplyActionInput) => {
      await new Promise<void>((resolve) => (answer = resolve))
      return applyAction(input)
    }) }
    await page.render(slow, <App />)
    await page.click(page.row(4), {}, 90)
    await page.click(page.button('Archive'), {}, 90)
    expect(page.rows()).toEqual([5, 3, 2, 1])
    expect(heading()).toBe('Subject 3')
    expect(undoBar()).toBeUndefined()
    answer()
    await page.settle()
    expect(slow.applyAction).toHaveBeenCalledWith({ messageIds: [4], action: { kind: 'archive' } })
    expect(undoBar()).toBe('Archived')
    await page.click(page.button('Undo'))
    expect(undoAction).toHaveBeenCalledWith(7)
    expect(page.rows()).toEqual([5, 4, 3, 2, 1])
    expect(undoBar()).toBeUndefined()
  })

  it('opens the previous message after the last one, and nothing after the only one', async () => {
    messages = [summary(2), summary(1)]
    await page.render(server().api, <App />)
    await page.click(page.row(1), {}, 90)
    await page.press('#')
    await page.settle(90)
    expect(heading()).toBe('Subject 2')
    await page.press('#')
    expect(heading()).toBeUndefined()
    expect(page.container.textContent).toContain('Select a message to read it')
  })

  it('puts a message back when the server fails, and says which one', async () => {
    await page.render(server({ applyAction: async () => fail('The mail server is offline.') }).api, <App />)
    await page.click(page.row(4), {}, 90)
    await page.press('e')
    expect(page.rows()).toEqual([5, 4, 3, 2, 1])
    expect(problem()).toContain('Could not be archived: “Subject 4”. The mail server is offline.')
    expect(undoBar()).toBeUndefined()
  })

  it('takes back a star that did not work', async () => {
    await page.render(server({ applyAction: async () => fail('No.') }).api, <App />)
    await page.click(page.row(4), {}, 90)
    await page.click(page.button('Star'))
    expect(page.row(4)!.querySelector('.star')).toBeNull()
    expect(page.button('Star')).toBeDefined()
  })

  it('keeps the failed part of a selection visible and selected', async () => {
    await page.render(server({}, [4]).api, <App />)
    for (const id of [5, 4, 3]) await page.click(page.row(id), { ctrlKey: true })
    await page.press('e')
    expect(page.rows()).toEqual([4, 2, 1])
    expect(checkedRows()).toEqual(['message-4'])
    expect(problem()).toContain('“Subject 4”. The server refused.')
    expect(undoBar()).toBe('Archived: 2 messages')
  })

  it('moves only to folders of the same account', async () => {
    const { api, applyAction } = server({
      listFolders: async () => ok([...folders, { ...folders[0]!, id: 9, accountId: 2, name: 'Foreign' }])
    })
    await page.render(api, <App />)
    await page.click(page.row(4), {}, 90)
    await page.press('m')
    const names = page.all('dialog .folder-choice button').map((item) => item.textContent)
    expect(names).toEqual(['Receipts', 'Archive'])
    await page.click(page.all('dialog .folder-choice button')[0])
    expect(applyAction).toHaveBeenCalledWith({ messageIds: [4], action: { kind: 'move', folderId: 2 } })
    expect(undoBar()).toBe('Moved to Receipts')
  })

  it('does not offer to move messages of several accounts', async () => {
    messages = [summary(2, { accountId: 2 }), summary(1)]
    await page.render(server({ listAccounts: async () => ok([account, { ...account, id: 2 }]) }).api, <App />)
    for (const id of [2, 1]) await page.click(page.row(id), { ctrlKey: true })
    expect((page.button('Move to a folder') as HTMLButtonElement).disabled).toBe(true)
  })

  it('sends quick changes one after the other', async () => {
    const order: string[] = []
    let finishFirst = (): void => {}
    const first = new Promise<void>((resolve) => (finishFirst = resolve))
    const { api } = server({
      applyAction: async ({ action }) => {
        order.push(`start ${action.kind}`)
        if (action.kind === 'star') await first
        order.push(`end ${action.kind}`)
        return ok({ activityId: 1, changed: 1, failed: [] })
      }
    })
    await page.render(api, <App />)
    await page.click(page.row(4), {}, 90)
    await page.press('s')
    await page.press('s')
    expect(order).toEqual(['start star'])
    finishFirst()
    await page.settle(60)
    expect(order).toEqual(['start star', 'end star', 'start unstar', 'end unstar'])
  })

  it('splits more than 200 messages and undoes all of them', async () => {
    messages = Array.from({ length: 450 }, (_, index) => summary(450 - index))
    const { api, applyAction, undoAction } = server()
    let id = 0
    await page.render({ ...api, applyAction: vi.fn(async (input) => {
      const result = await applyAction(input)
      return result.ok ? ok({ ...result.value, activityId: ++id }) : result
    }) }, <App />)
    await page.click(page.row(450), { ctrlKey: true })
    await page.click(page.button('All 450'))
    await page.press('s')
    expect(applyAction.mock.calls.map(([input]) => input.messageIds.length)).toEqual([200, 200, 50])
    await page.press('z')
    expect(undoAction.mock.calls.map((call) => (call as unknown[])[0])).toEqual([3, 2, 1])
  })
})

describe('selecting several', () => {
  it('uses checkboxes, Ctrl and Shift, and clears with Escape', async () => {
    await page.render(server().api, <App />)
    await page.click(page.row(5)!.querySelector('.row-check'))
    expect(checkedRows()).toEqual(['message-5'])
    expect(heading()).toBeUndefined()
    await page.click(page.row(3), { shiftKey: true })
    expect(checkedRows()).toEqual(['message-5', 'message-4', 'message-3'])
    await page.click(page.row(4), { ctrlKey: true })
    expect(checkedRows()).toEqual(['message-5', 'message-3'])
    expect(page.container.querySelector('.selection-count strong')!.textContent).toBe('2 selected')
    await page.press('Escape')
    expect(checkedRows()).toEqual([])
    expect(page.container.querySelector('.selection')).toBeNull()
  })

  it('selects the open message with x and clears when another is opened', async () => {
    await page.render(server().api, <App />)
    await page.click(page.row(4), {}, 90)
    await page.press('x')
    expect(checkedRows()).toEqual(['message-4'])
    await page.click(page.row(3), {}, 90)
    expect(checkedRows()).toEqual([])
  })
})

describe('keys', () => {
  const key = (value: string, init: KeyboardEventInit = {}, target: Element = document.body) => {
    let command: unknown
    const listen = (event: KeyboardEvent) => (command = commandFor(event))
    document.addEventListener('keydown', listen, { once: true })
    target.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, ...init }))
    return command
  }

  it('leaves typing, dialogs, browser shortcuts and held keys alone', () => {
    const box = document.body.appendChild(document.createElement('div'))
    box.innerHTML = '<input><textarea></textarea><dialog open><button></button></dialog><button id="b"></button>'
    expect(key('e', {}, box.querySelector('#b')!)).toBe('archive')
    for (const selector of ['input', 'textarea', 'dialog button']) {
      for (const value of ['e', '#', 'j', '?', '/']) expect(key(value, {}, box.querySelector(selector)!)).toBeNull()
    }
    for (const value of ['e', 's', 'u']) expect(key(value, { ctrlKey: true })).toBeNull()
    expect(key('e', { repeat: true })).toBeNull()
    expect(key('j', { repeat: true })).toBe('next')
    expect(key('k', { ctrlKey: true }, box.querySelector('input')!)).toBe('search')
    expect(key('constructor')).toBeNull()
    box.remove()
  })

  it('accepts # typed with AltGr', () => {
    expect(key('#', { ctrlKey: true, altKey: true, modifierAltGraph: true })).toBe('trash')
  })

  it('shows the shortcuts with ?', async () => {
    await page.render(server().api, <App />)
    await page.press('?')
    expect(page.container.querySelector('dialog')!.textContent).toContain('Keyboard shortcuts')
  })

  it('continues with the right row after the open one left the view', async () => {
    messages = [4, 3, 2, 1].map((id) => summary(id, { seen: false }))
    await page.render(server().api, <App />)
    await page.click(page.row(3), {}, 90)
    messages = messages.filter((message) => message.id !== 3)
    await page.emit({ type: 'messages-changed', accountId: 1 })
    await page.settle()
    await page.press('j')
    await page.settle(90)
    expect(heading()).toBe('Subject 2')
  })
})

describe('reading marks as read', () => {
  beforeEach(() => {
    messages = [3, 2, 1].map((id) => summary(id, { seen: false }))
  })

  it('after two seconds, without an undo bar', async () => {
    const { api, applyAction } = server()
    await page.render(api, <App />)
    // Effects run at the end of each step, so the two seconds start after this one.
    await page.click(page.row(3), {}, 90)
    await page.settle(1700)
    expect(applyAction).not.toHaveBeenCalled()
    await page.settle(500)
    expect(applyAction).toHaveBeenCalledWith({ messageIds: [3], action: { kind: 'mark-read' } })
    expect(isUnread(3)).toBe(false)
    expect(undoBar()).toBeUndefined()
  })

  it('not again after the owner marked it unread', async () => {
    const { api, applyAction } = server()
    await page.render(api, <App />)
    await page.click(page.row(3), {}, 90)
    await page.settle(2100)
    expect(isUnread(3)).toBe(false)
    await page.press('u')
    expect(isUnread(3)).toBe(true)
    await page.settle(2300)
    expect(applyAction.mock.calls.map(([input]) => input.action.kind)).toEqual(['mark-read', 'mark-unread'])
    expect(isUnread(3)).toBe(true)
  }, 10_000)

  it('not again after an undo', async () => {
    const { api, applyAction } = server()
    await page.render(api, <App />)
    await page.click(page.row(3), {}, 90)
    await page.press('u')
    expect(isUnread(3)).toBe(false)
    await page.press('z')
    expect(isUnread(3)).toBe(true)
    await page.settle(2300)
    expect(applyAction).toHaveBeenCalledTimes(1)
    expect(isUnread(3)).toBe(true)
  }, 10_000)

  it('decides once per opening', () => {
    vi.useFakeTimers()
    const read = vi.fn()
    const auto = new AutoRead()
    auto.open(1, read)
    vi.advanceTimersByTime(1900)
    auto.open(2, read)
    vi.advanceTimersByTime(1900)
    expect(read).not.toHaveBeenCalled()
    vi.advanceTimersByTime(100)
    auto.open(2, read)
    vi.advanceTimersByTime(5000)
    expect(read.mock.calls).toEqual([[2]])
    auto.open(3, read)
    auto.leaveAlone()
    vi.advanceTimersByTime(5000)
    auto.open(4, read)
    auto.close()
    vi.advanceTimersByTime(5000)
    expect(read).toHaveBeenCalledTimes(1)
  })
})

describe('changes over the list', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve))

  it('survive an answer that is older than the change', async () => {
    const answers: ((messages: MessageSummary[]) => void)[] = []
    const list = new MessageListController({
      listMessages: () => new Promise((resolve) => answers.push((found) => resolve(ok({ messages: found, next: null }))))
    })
    list.setView({ kind: 'unified', filter: 'all' })
    answers[0]!(messages)
    await flush()
    void list.refresh()
    const change = list.change([4], { kind: 'archive' })
    change.finish([])
    // This refresh started before the change was confirmed and still contains the message.
    answers[1]!(messages)
    await flush()
    expect(list.getState().messages.map(({ id }) => id)).toEqual([5, 3, 2, 1])
    answers[2]!(messages.filter(({ id }) => id !== 4))
    await flush()
    expect(list.getState().messages.map(({ id }) => id)).toEqual([5, 3, 2, 1])
    // From here on only the server's word counts: the message comes back when it is undone.
    void list.refresh()
    answers[3]!(messages)
    await flush()
    expect(list.getState().messages.map(({ id }) => id)).toEqual([5, 4, 3, 2, 1])
  })

  it('follow the filter of the view', async () => {
    messages = messages.map((message) => ({ ...message, seen: false }))
    const list = new MessageListController({ listMessages: async () => ok({ messages, next: null }) })
    list.setView({ kind: 'unified', filter: 'unread' })
    await flush()
    list.change([5], { kind: 'mark-read' })
    list.change([5], { kind: 'star' })
    list.change([4], { kind: 'star' })
    expect(list.getState().messages.map(({ id, flagged }) => [id, flagged])).toEqual([[4, true], [3, false], [2, false], [1, false]])
  })

  it('finds the next message', () => {
    expect(nextAfter(messages, 4, new Set([4, 3]))?.id).toBe(2)
    expect(nextAfter(messages, 1, new Set([1, 2]))?.id).toBe(3)
    expect(nextAfter(messages, 1, new Set([1, 2, 3, 4, 5]))).toBeNull()
  })
})

describe('search', () => {
  const field = () => page.container.querySelector('input[aria-label="Search mail"]')

  it('waits for a pause and never shows an answer for older words', async () => {
    const answers = new Map<string, () => void>()
    const searchMessages = vi.fn<MamailApi['searchMessages']>(({ text }) =>
      new Promise((resolve) => answers.set(text, () => resolve(ok({ messages: [summary(text.length, { subject: text })], next: null })))))
    await page.render(server({ searchMessages }).api, <App />)
    await page.press('/')
    await page.settle(30)
    expect(document.activeElement).toBe(field())
    for (const text of ['i', 'in', 'inv']) await page.type(field(), text)
    await page.settle(300)
    expect(searchMessages.mock.calls.map(([input]) => input)).toEqual([{ text: 'inv', limit: 50 }])
    await page.type(field(), 'invoice')
    await page.settle(300)
    answers.get('invoice')!()
    await page.settle()
    answers.get('inv')!()
    await page.settle()
    expect(page.all('.row-subject').map((item) => item.textContent)).toEqual(['invoice'])
    expect(page.container.textContent).toContain('searched only for mail that was opened before')
    expect(page.container.querySelector('.row-folder')!.textContent).toBe('Inbox')
  })

  it('loads further pages with the cursor', async () => {
    const first = Array.from({ length: 50 }, (_, index) => summary(100 - index))
    const searchMessages = vi.fn<MamailApi['searchMessages']>(async ({ before }) =>
      before ? ok({ messages: [summary(1)], next: null }) : ok({ messages: first, next: { date: 51_000, id: 51 } }))
    await page.render(server({ searchMessages }).api, <App />)
    await page.type(field(), 'x')
    await page.settle(300)
    const list = page.container.querySelector('[role=listbox]')!
    list.scrollTop = 84 * 45
    list.dispatchEvent(new Event('scroll'))
    await page.settle(20)
    expect(searchMessages).toHaveBeenLastCalledWith({ text: 'x', limit: 50, before: { date: 51_000, id: 51 } })
  })

  it('says when nothing was found and returns to the mailbox', async () => {
    await page.render(server().api, <App />)
    await page.type(field(), 'zebra')
    await page.settle(300)
    expect(page.container.querySelector('.empty')!.textContent).toContain('Nothing found for “zebra”')
    await page.press('Escape', {}, field()!)
    await page.settle()
    expect((field() as HTMLInputElement).value).toBe('')
    expect(page.rows()).toEqual([5, 4, 3, 2, 1])
  })
})

describe('narrow windows', () => {
  it('show one pane at a time', () => {
    const state = { menuOpen: false, area: 'mail', hasMessage: false } as const
    expect(visiblePane(state)).toBe('list')
    expect(visiblePane({ ...state, hasMessage: true })).toBe('message')
    expect(visiblePane({ ...state, area: 'agent' })).toBe('agent')
    expect(visiblePane({ ...state, area: 'agent', menuOpen: true })).toBe('folders')
  })

  describe('in the app', () => {
    const pane = () => page.container.querySelector<HTMLElement>('.layout')!.dataset.pane
    beforeEach(() => {
      vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    })
    afterEach(() => void vi.unstubAllGlobals())

    it('go back with the button and with the browser', async () => {
      await page.render(server().api, <App />)
      await page.click(page.row(4), {}, 90)
      expect(pane()).toBe('message')
      await page.click(page.button('Back to the list'), {}, 30)
      expect(pane()).toBe('list')
      await page.click(page.row(4), {}, 90)
      history.back()
      await page.settle(30)
      expect(pane()).toBe('list')
      await page.click(page.button('Show mailboxes'))
      expect(pane()).toBe('folders')
      await page.click(page.button('›Agent'))
      expect(pane()).toBe('agent')
    })

    it('add to a selection by tapping the row', async () => {
      await page.render(server().api, <App />)
      await page.click(page.row(5)!.querySelector('.row-check'))
      await page.click(page.row(3))
      expect(checkedRows()).toEqual(['message-5', 'message-3'])
      expect(pane()).toBe('list')
    })
  })
})