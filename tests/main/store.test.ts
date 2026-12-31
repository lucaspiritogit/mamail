import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { MessageCursor, MessageView } from '@shared/types'
import { MailStore, pageSql, type IncomingMessage } from '../../src/main/db/store'
import { tempDir } from './helpers'

let dir: ReturnType<typeof tempDir>
let store: MailStore
let inbox: number
let accountId: number

const message = (uid: number, date: number): IncomingMessage => ({
  uid,
  dedupeKey: `key-${uid}`,
  messageId: null,
  subject: `Subject ${uid}`,
  from: { name: 'Ann', address: 'ann@example.org' },
  to: [],
  cc: [],
  date,
  size: 1,
  snippet: 'needle',
  hasAttachments: false,
  flags: []
})

beforeEach(() => {
  dir = tempDir()
  store = new MailStore(join(dir.path, 'mail.db'))
  const server = { host: 'imap.example.org', port: 993, secure: true }
  accountId = store.addAccount(
    { email: 'a@example.org', label: 'A', username: 'a', provider: 'generic', imap: server, smtp: null },
    Buffer.from('x')
  ).id
  store.replaceFolders(accountId, [{ path: 'INBOX', name: 'Inbox', role: 'inbox' }])
  inbox = store.folderStates(accountId)[0]!.id
})

afterEach(() => {
  store.close()
  dir.remove()
})

it('pages through equal dates without skipping or repeating', () => {
  // 40 messages on only three different dates.
  store.saveMessages(
    accountId,
    inbox,
    Array.from({ length: 40 }, (_, i) => message(i + 1, 1000 + (i % 3)))
  )
  const views: MessageView[] = [
    { kind: 'unified', filter: 'all' },
    { kind: 'unified', filter: 'unread' },
    { kind: 'folder', folderId: inbox }
  ]
  for (const view of views) {
    const seen: number[] = []
    let before: MessageCursor | undefined
    do {
      const page = store.listMessages({ view, limit: 7, ...(before ? { before } : {}) })
      seen.push(...page.messages.map((entry) => entry.id))
      before = page.next ?? undefined
    } while (before)
    expect(seen).toHaveLength(40)
    expect(new Set(seen).size).toBe(40)
  }
})

it.each<MessageView>([
  { kind: 'unified', filter: 'all' },
  { kind: 'unified', filter: 'unread' },
  { kind: 'unified', filter: 'flagged' },
  { kind: 'folder', folderId: 1 }
])('answers %j from an index, without sorting', (view) => {
  const { text, args } = pageSql({ view, limit: 5, before: { date: 5, id: 5 } })
  const db = new Database(join(dir.path, 'mail.db'), { readonly: true })
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...args) as { detail: string }[]
  db.close()
  const plan = rows.map((row) => row.detail).join('\n')
  expect(plan).toMatch(/USING (COVERING )?INDEX (messages_inbox|locations_page)/)
  expect(plan).not.toMatch(/TEMP B-TREE|SCAN/)
})

it('lists a mail once when a folder has it twice, unread if either copy is', () => {
  store.saveMessages(accountId, inbox, [{ ...message(1, 1000), flags: ['\\Seen'] }, { ...message(2, 1000), dedupeKey: 'key-1' }])
  for (const view of [{ kind: 'unified', filter: 'all' }, { kind: 'folder', folderId: inbox }] as MessageView[]) {
    const { messages } = store.listMessages({ view, limit: 5 })
    expect(messages).toHaveLength(1)
    expect(messages[0]!.seen).toBe(false)
  }
  expect(store.listFolders()[0]!.unread).toBe(1)
})

it('keeps the search index in step with the messages', () => {
  store.saveMessages(accountId, inbox, [message(1, 1000)])
  const { id } = store.listMessages({ view: { kind: 'unified', filter: 'all' }, limit: 1 }).messages[0]!
  const hits = (word: string): unknown[] => {
    const db = new Database(join(dir.path, 'mail.db'), { readonly: true })
    const rows = db.prepare('SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?').pluck().all(word)
    db.close()
    return rows
  }
  expect(hits('needle')).toEqual([id])
  store.saveBody(id, { html: null, text: 'haystack', attachments: [] }, 'haystack', 'haystack')
  expect(hits('needle')).toEqual([])
  expect(hits('haystack')).toEqual([id])
  store.deleteUids(inbox, [1])
  store.deleteOrphans(accountId)
  expect(hits('haystack')).toEqual([])
  expect(store.getBody(id)).toBeNull()
})

it('keeps its data when opened again', () => {
  store.saveMessages(accountId, inbox, [message(1, 1000)])
  store.close()
  store = new MailStore(join(dir.path, 'mail.db'))
  expect(store.listMessages({ view: { kind: 'unified', filter: 'all' }, limit: 5 }).messages).toHaveLength(1)
})
