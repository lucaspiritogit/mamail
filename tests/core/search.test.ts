import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MessageCursor, SearchInput } from '@shared/types'
import { MailStore, type IncomingMessage } from '../../src/core/db/store'
import { applyActionInput, searchInput } from '../../src/core/validate'
import { tempDir } from './helpers'

let dir: ReturnType<typeof tempDir>
let store: MailStore
let accountId: number
let folders: Record<string, number>
let uid = 0

const server = { host: 'imap.example.org', port: 993, secure: true }
const addAccount = (email: string): number =>
  store.addAccount({ email, label: 'A', username: 'a', provider: 'generic', imap: server, smtp: null }, Buffer.from('x')).id

const mail = (subject: string, overrides: Partial<IncomingMessage> = {}): IncomingMessage => ({
  uid: ++uid,
  dedupeKey: `key-${uid}`,
  messageId: null,
  subject,
  from: { name: 'Ann Smith', address: 'ann@example.org' },
  to: [],
  cc: [],
  date: 1000 + uid,
  size: 1,
  snippet: '',
  hasAttachments: false,
  flags: [],
  ...overrides
})

const find = (text: string, rest: Partial<SearchInput> = {}): string[] =>
  store.search({ text, limit: 50, ...rest }).messages.map((message) => message.subject)

beforeEach(() => {
  uid = 0
  dir = tempDir()
  store = new MailStore(join(dir.path, 'mail.db'))
  accountId = addAccount('a@example.org')
  store.replaceFolders(accountId, [
    { path: 'INBOX', name: 'Inbox', role: 'inbox' },
    { path: 'Work', name: 'Work', role: 'other' },
    { path: 'Junk', name: 'Junk', role: 'junk' },
    { path: 'Trash', name: 'Trash', role: 'trash' }
  ])
  folders = Object.fromEntries(store.folderStates(accountId).map((folder) => [folder.path, folder.id]))
})

afterEach(() => {
  store.close()
  dir.remove()
})

describe('search', () => {
  it('finds words in subject, sender, preview and opened text, in any order', () => {
    store.saveMessages(accountId, folders.INBOX!, [mail('Invoice for March', { snippet: 'Please pay soon' }), mail('Lunch')])
    expect(find('march INVOICE')).toEqual(['Invoice for March'])
    expect(find('smith')).toEqual(['Lunch', 'Invoice for March'])
    expect(find('ann@example.org lunch')).toEqual(['Lunch'])
    expect(find('pay')).toEqual(['Invoice for March'])
    expect(find('invoice lunch')).toEqual([])
    const { id } = store.search({ text: 'lunch', limit: 1 }).messages[0]!
    store.saveBody(id, { html: null, text: 'x', attachments: [] }, 'x', 'See you at the harbour')
    expect(find('harbour')).toEqual(['Lunch'])
  })

  it('completes only the last word', () => {
    store.saveMessages(accountId, folders.INBOX!, [mail('Invoice for March')])
    expect(find('invoice mar')).toEqual(['Invoice for March'])
    expect(find('inv march')).toEqual([])
  })

  it('ignores accents and case', () => {
    store.saveMessages(accountId, folders.INBOX!, [mail('Reunión en Córdoba'), mail('Übergröße 東京')])
    expect(find('reunion cordoba')).toEqual(['Reunión en Córdoba'])
    expect(find('REUNIÓN')).toEqual(['Reunión en Córdoba'])
    expect(find('uberg')).toEqual(['Übergröße 東京'])
    expect(find('東京')).toEqual(['Übergröße 東京'])
  })

  it('treats FTS5 syntax as text', () => {
    store.saveMessages(accountId, folders.INBOX!, [mail('alpha NOT beta-gamma "quoted" c++ 50%'), mail('alpha')])
    const both = ['alpha', 'alpha NOT beta-gamma "quoted" c++ 50%']
    const one = [both[1]]
    for (const text of ['alpha NOT beta', 'beta-gam', '"quoted', 'quoted"', '"alpha not"', 'c++', '50%', 'alpha - beta']) {
      expect(find(text), text).toEqual(one)
    }
    for (const text of ['alph*', 'alpha *', '* alpha', '^alpha', '(alpha', 'alpha)', '{alpha}', "'alpha'", 'alpha -', '"" alpha']) {
      expect(find(text), text).toEqual(both)
    }
    for (const text of ['subject:beta', 'alpha OR beta', 'NEAR(alpha beta, 5)', 'alpha AND beta', '-alpha x', 'a"b"c OR *']) {
      expect(find(text), text).toEqual([])
    }
    for (const text of ['*', '-', ':', '"', '""', '" "', '()', '^', '+ - *', '\u{1F600}', '\ud800', "';--"]) {
      expect(find(text), text).toEqual([])
    }
  })

  it('leaves out mail that is only in trash or junk', () => {
    store.saveMessages(accountId, folders.Trash!, [mail('needle trash')])
    store.saveMessages(accountId, folders.Junk!, [mail('needle junk')])
    const both = mail('needle both')
    store.saveMessages(accountId, folders.Trash!, [both])
    store.saveMessages(accountId, folders.Work!, [both])
    const { messages } = store.search({ text: 'needle', limit: 10 })
    expect(messages).toMatchObject([{ subject: 'needle both', folderId: folders.Work }])
  })

  it('can be limited to one account, and pages without gaps or repeats', () => {
    const second = addAccount('b@example.org')
    store.replaceFolders(second, [{ path: 'INBOX', name: 'Inbox', role: 'inbox' }])
    store.saveMessages(second, store.folderStates(second)[0]!.id, [mail('needle other')])
    store.saveMessages(
      accountId,
      folders.INBOX!,
      Array.from({ length: 40 }, (_, i) => mail('needle', { date: 1000 + (i % 3) }))
    )
    expect(find('needle', { accountId: second })).toEqual(['needle other'])
    const seen: number[] = []
    let before: MessageCursor | undefined
    do {
      const page = store.search({ text: 'need', accountId, limit: 7, ...(before ? { before } : {}) })
      seen.push(...page.messages.map((entry) => entry.id))
      before = page.next ?? undefined
    } while (before)
    expect(seen).toHaveLength(40)
    expect(new Set(seen).size).toBe(40)
  })

  it('is fast on 100,000 messages, for rare and for common words', () => {
    for (let i = 0; i < 100; i++) {
      store.saveMessages(
        accountId,
        folders.INBOX!,
        Array.from({ length: 1000 }, (_, j) =>
          mail(`Report ${i * 1000 + j}`, { snippet: 'The quick brown fox jumps over the lazy dog and keeps running for a while' })
        )
      )
    }
    const time = (text: string, before?: MessageCursor): number => {
      const start = performance.now()
      expect(store.search({ text, limit: 100, ...(before ? { before } : {}) }).messages.length).toBeGreaterThan(0)
      return performance.now() - start
    }
    const times = { rare: time('99123'), common: time('report'), prefix: time('r'), deep: time('fox', { date: 50_000, id: 50_000 }) }
    // Generous, because test machines are busy. Around 100 ms at most is normal.
    expect(Math.max(...Object.values(times)), JSON.stringify(times)).toBeLessThan(1000)
  }, 60_000)
})

describe('validators', () => {
  it('accepts and cleans good input', () => {
    expect(applyActionInput({ messageIds: [2, 1, 2], action: { kind: 'star', extra: 1 }, more: 1 })).toEqual({
      messageIds: [2, 1],
      action: { kind: 'star' }
    })
    expect(applyActionInput({ messageIds: [1], action: { kind: 'move', folderId: 3 } }).action).toEqual({ kind: 'move', folderId: 3 })
    expect(searchInput({ text: ' a\tb\n', limit: 9999, accountId: 1, before: { date: 5, id: 6 } })).toEqual({
      text: 'a b',
      limit: 500,
      accountId: 1,
      before: { date: 5, id: 6 }
    })
  })

  it.each([
    null,
    {},
    { messageIds: [], action: { kind: 'star' } },
    { messageIds: Array.from({ length: 201 }, (_, i) => i + 1), action: { kind: 'star' } },
    { messageIds: [0], action: { kind: 'star' } },
    { messageIds: ['1'], action: { kind: 'star' } },
    { messageIds: [1], action: { kind: 'delete' } },
    { messageIds: [1], action: { kind: 'move' } }
  ])('refuses the action %#', (input) => {
    expect(() => applyActionInput(input)).toThrow()
  })

  it.each([
    { text: '', limit: 1 },
    { text: '   ', limit: 1 },
    { text: 'x'.repeat(201), limit: 1 },
    { text: 'a\u0000b', limit: 1 },
    { text: 5, limit: 1 },
    { text: 'a', limit: 0 },
    { text: 'a', limit: 1, accountId: 'x' },
    { text: 'a', limit: 1, before: { date: 'x', id: 1 } }
  ])('refuses the search %#', (input) => {
    expect(() => searchInput(input)).toThrow()
  })
})
