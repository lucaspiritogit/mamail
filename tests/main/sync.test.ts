import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MailEngine } from '../../src/main/engine'
import { createImapClient } from '../../src/main/sync/client'
import { FakeImap, READ_ONLY_COMMANDS } from './fake-imap'
import { account, createEngine, fakeSecretBox, list, resync, statusOf, subjects, tempDir, until, untilIdle } from './helpers'

let dir: ReturnType<typeof tempDir>
let file: string
let imap: FakeImap
let port: number
const engines: MailEngine[] = []

const start = (options?: Parameters<typeof createEngine>[1]): ReturnType<typeof createEngine> => {
  const created = createEngine(file, options)
  engines.push(created.engine)
  return created
}

beforeEach(async () => {
  dir = tempDir()
  file = join(dir.path, 'mail.db')
  imap = new FakeImap()
  port = await imap.listen()
})

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.stop()))
  await imap.close()
  dir.remove()
})

describe.each([
  ['a basic server', []],
  ['CONDSTORE', ['CONDSTORE']],
  ['QRESYNC', ['CONDSTORE', 'QRESYNC']]
])('sync with %s', (_name, capabilities) => {
  beforeEach(() => {
    imap.capabilities = capabilities
  })

  it('follows first sync, new mail, flag changes, deletions and a UIDVALIDITY reset', async () => {
    for (let i = 0; i < 3; i++) imap.add('INBOX')
    const { engine, events } = start()
    const { id } = await engine.addAccount(account(port))
    await untilIdle(engine, id)
    expect(subjects(engine)).toEqual(['Message 3', 'Message 2', 'Message 1'])
    expect(list(engine)[0]).toMatchObject({ snippet: 'Hello number 3', fromName: 'Ann', seen: false, flagged: false })
    expect(engine.listFolders()[0]).toMatchObject({ role: 'inbox', unread: 3 })
    expect(events.map((event) => event.type)).toContain('messages-changed')

    imap.add('INBOX', { subject: 'New one' })
    await resync(engine, id)
    expect(subjects(engine)).toEqual(['New one', 'Message 3', 'Message 2', 'Message 1'])

    imap.setFlags('INBOX', 2, ['\\Seen', '\\Flagged'])
    await resync(engine, id)
    expect(subjects(engine, { kind: 'unified', filter: 'flagged' })).toEqual(['Message 2'])
    expect(subjects(engine, { kind: 'unified', filter: 'unread' })).toEqual(['New one', 'Message 3', 'Message 1'])
    expect(engine.listFolders()[0]!.unread).toBe(3)

    // One goes while another arrives, so the message count alone does not give it away.
    imap.expunge('INBOX', 1)
    imap.add('INBOX', { subject: 'Newest' })
    await resync(engine, id)
    expect(subjects(engine)).toEqual(['Newest', 'New one', 'Message 3', 'Message 2'])

    const box = imap.mailboxes.get('INBOX')!
    box.uidValidity = 2
    box.uidNext = 1
    box.messages = []
    imap.add('INBOX', { subject: 'After reset' })
    await resync(engine, id)
    expect(subjects(engine)).toEqual(['After reset'])
  })
})

describe('sync', () => {
  it('limits the first sync to the newest mail, then fetches the rest in the background', async () => {
    for (let i = 0; i < 25; i++) imap.add('INBOX')
    const { engine } = start({ config: { firstSyncSize: 10, batchSize: 4, backfillPauseMs: 150 } })
    const { id } = await engine.addAccount(account(port))
    await untilIdle(engine, id)
    const first = subjects(engine)
    expect(first.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => `Message ${25 - i}`))
    expect(first.length).toBeLessThan(25)
    await until(() => list(engine).length === 25, 'the backfill')
  })

  it('resumes the backfill after a restart', async () => {
    for (let i = 0; i < 12; i++) imap.add('INBOX')
    const first = start({ config: { firstSyncSize: 4, batchSize: 4, backfillPauseMs: 60_000 } }).engine
    const { id } = await first.addAccount(account(port))
    await untilIdle(first, id)
    await engines.splice(0)[0]!.stop()

    const second = start({ config: { batchSize: 4 } }).engine
    second.start()
    await until(() => list(second).length === 12, 'the rest')
  })

  it('stores a mail once when it is in several folders, and never merges accounts', async () => {
    const shared = { messageId: '<same@example.org>', date: new Date('2026-02-01T10:00:00Z'), subject: 'Shared' }
    imap.addMailbox('Archive', '\\Archive')
    imap.add('INBOX', shared)
    imap.add('INBOX', shared)
    imap.add('Archive', shared)
    // The same Message-ID on a different mail must not hide it.
    imap.add('INBOX', { ...shared, subject: 'Copied ID', from: 'eve@example.org' })
    const { engine } = start()
    const a = await engine.addAccount(account(port))
    const b = await engine.addAccount(account(port, { email: 'other@example.org' }))
    await untilIdle(engine, a.id)
    await untilIdle(engine, b.id)

    expect(subjects(engine).sort()).toEqual(['Copied ID', 'Copied ID', 'Shared', 'Shared'])
    const shown = list(engine).filter((message) => message.subject === 'Shared')
    expect(new Set(shown.map((message) => message.accountId))).toEqual(new Set([a.id, b.id]))
    const archive = engine.listFolders().find((folder) => folder.role === 'archive' && folder.accountId === a.id)!
    expect(list(engine, { kind: 'folder', folderId: archive.id })[0]!.id).toBe(
      shown.find((message) => message.accountId === a.id)!.id
    )
  })

  it('tells mail without a Message-ID apart', async () => {
    imap.add('INBOX', { messageId: null, subject: 'One' })
    imap.add('INBOX', { messageId: null, subject: 'Two' })
    const { engine } = start()
    const { id } = await engine.addAccount(account(port))
    await untilIdle(engine, id)
    expect(subjects(engine)).toEqual(['Two', 'One'])
  })

  it('uses the Gmail message id across labels and skips the virtual labels', async () => {
    imap.capabilities = ['X-GM-EXT-1', 'CONDSTORE']
    imap.addMailbox('[Gmail]/All Mail', '\\All')
    imap.addMailbox('[Gmail]/Starred', '\\Flagged')
    imap.add('INBOX', { gmailId: '777', messageId: '<a@example.org>' })
    imap.add('[Gmail]/All Mail', { gmailId: '777', messageId: '<b@example.org>' })
    const { engine } = start()
    const { id } = await engine.addAccount(account(port, { provider: 'gmail' }))
    await untilIdle(engine, id)
    const folders = engine.listFolders()
    expect(folders.map((folder) => folder.role)).toEqual(['inbox', 'all'])
    const [inbox, all] = folders.map((folder) => list(engine, { kind: 'folder', folderId: folder.id }))
    expect(all![0]!.id).toBe(inbox![0]!.id)
  })

  it('maps roles by special-use first and by name otherwise', async () => {
    imap.addMailbox('Sent')
    imap.addMailbox('Real Sent', '\\Sent')
    imap.addMailbox('Papelera')
    imap.addMailbox('Projects')
    const { engine } = start()
    const { id } = await engine.addAccount(account(port))
    await untilIdle(engine, id)
    const roles = Object.fromEntries(engine.listFolders().map((folder) => [folder.path, folder.role]))
    expect(roles).toEqual({
      INBOX: 'inbox',
      'Real Sent': 'sent',
      Sent: 'other',
      Papelera: 'trash',
      Projects: 'other'
    })
  })

  it('keeps syncing one account while another one fails', async () => {
    const broken = new FakeImap()
    const brokenPort = await broken.listen()
    const { engine } = start()
    const bad = await engine.addAccount(account(brokenPort, { email: 'bad@example.org' }))
    const good = await engine.addAccount(account(port))
    await untilIdle(engine, bad.id)
    await untilIdle(engine, good.id)

    await broken.close()
    engine.syncNow(bad.id)
    await until(() => statusOf(engine, bad.id) === 'error', 'the error')
    imap.add('INBOX', { subject: 'Still works' })
    await resync(engine, good.id)
    expect(subjects(engine)).toContain('Still works')
    expect(statusOf(engine, good.id)).toBe('idle')
    expect(engine.listAccounts().find((entry) => entry.id === bad.id)!.lastError).toMatch(/refused the connection/)
  })

  it('tells a rejected password from a network problem, and recovers from a dropped connection', async () => {
    imap.add('INBOX')
    const { engine } = start()
    const { id } = await engine.addAccount(account(port))
    await untilIdle(engine, id)

    imap.dropConnections()
    imap.add('INBOX', { subject: 'After the drop' })
    await until(() => {
      engine.syncNow(id)
      return subjects(engine).includes('After the drop')
    }, 'recovery')

    imap.password = 'changed'
    imap.dropConnections()
    await until(() => {
      if (statusOf(engine, id) === 'auth-error') return true
      engine.syncNow(id)
      return false
    }, 'the auth error')
  })

  it('removes an account and its mail locally', async () => {
    imap.add('INBOX')
    const { engine } = start()
    const { id } = await engine.addAccount(account(port))
    await untilIdle(engine, id)
    await engine.removeAccount(id)
    expect(engine.listAccounts()).toEqual([])
    expect(engine.listFolders()).toEqual([])
    expect(list(engine)).toEqual([])
    expect(imap.mailboxes.get('INBOX')!.messages).toHaveLength(1)
  })
})

describe('read-only guarantee', () => {
  it.each([[[]], [['CONDSTORE', 'QRESYNC']]])('never sends a mutating command (%j)', async (capabilities) => {
    imap.capabilities = capabilities
    imap.add('INBOX')
    imap.add('INBOX')
    const { engine } = start()
    const { id } = await engine.addAccount(account(port))
    await untilIdle(engine, id)
    imap.expunge('INBOX', 1)
    imap.setFlags('INBOX', 2, ['\\Flagged'])
    await resync(engine, id)

    const detail = await engine.getMessage(list(engine)[0]!.id)
    expect(detail.text).toContain('Hello number 2')
    expect(detail.to[0]!.address).toBe('me@example.org')
    await resync(engine, id)
    expect(list(engine)[0]!.seen).toBe(false)
    expect([...imap.mailboxes.get('INBOX')!.messages[0]!.flags]).toEqual(['\\Flagged'])

    const fetches = imap.commands.filter((command) => command.startsWith('UID FETCH'))
    expect(fetches.some((command) => command.includes('BODY.PEEK[]'))).toBe(true)
    expect(fetches.filter((command) => /BODY\[|RFC822(?!\.SIZE)/.test(command))).toEqual([])
    const names = imap.commands.map((command) => /^(UID \w+|\w+)/.exec(command)![0])
    expect(names.filter((name) => !READ_ONLY_COMMANDS.has(name))).toEqual([])
  })

  it('opens a cached mail without the server', async () => {
    imap.add('INBOX')
    const { engine } = start()
    const { id } = await engine.addAccount(account(port))
    await untilIdle(engine, id)
    const message = list(engine)[0]!
    await engine.getMessage(message.id)
    const sent = imap.commands.length
    expect((await engine.getMessage(message.id)).text).toContain('Hello number 1')
    expect(imap.commands.length).toBe(sent)
  })
})

describe('adding an account', () => {
  const accountRows = (): number => {
    const db = new Database(file, { readonly: true })
    try {
      return db.prepare('SELECT (SELECT COUNT(*) FROM accounts) + (SELECT COUNT(*) FROM credentials)').pluck().get() as number
    } finally {
      db.close()
    }
  }

  it('saves nothing when the password is wrong', async () => {
    const { engine } = start()
    await expect(engine.addAccount(account(port, { password: 'wrong' }))).rejects.toThrow(/rejected the login/)
    expect(engine.listAccounts()).toEqual([])
    expect(accountRows()).toBe(0)
  })

  it('refuses without contacting the server when encryption is unavailable', async () => {
    const { engine } = start({ secretBox: fakeSecretBox(false) })
    await expect(engine.addAccount(account(port))).rejects.toThrow(/secure password storage/)
    expect(imap.commands).toEqual([])
    expect(accountRows()).toBe(0)
  })

  it('refuses a duplicate', async () => {
    const { engine } = start()
    await engine.addAccount(account(port))
    await expect(engine.addAccount(account(port, { email: 'ME@example.org' }))).rejects.toThrow(/already/)
  })

  it('stores the password encrypted only', async () => {
    const { engine } = start()
    await engine.addAccount(account(port))
    const db = new Database(file, { readonly: true })
    const row = db.prepare('SELECT * FROM accounts').get()
    const secret = db.prepare('SELECT secret FROM credentials').pluck().get() as Buffer
    db.close()
    expect(JSON.stringify(row)).not.toContain('secret')
    expect(secret.toString()).not.toContain('secret')
    expect(JSON.stringify(engine.listAccounts())).not.toContain('secret')
  })

  it('the real client never sends a password to a server without STARTTLS', async () => {
    const { engine } = start({ createClient: createImapClient })
    await expect(engine.addAccount(account(port))).rejects.toThrow(/secure connection/)
    expect(imap.commands.length).toBeGreaterThan(0)
    expect(imap.commands).not.toContain('LOGIN')
  })
})
