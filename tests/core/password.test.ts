import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { migrate } from '../../src/core/db/migrations'
import type { MailEngine } from '../../src/core/engine'
import { FakeImap } from './fake-imap'
import { account, createEngine, fakeSecretBox, list, statusOf, subjects, tempDir, until, untilIdle } from './helpers'

let dir: ReturnType<typeof tempDir>
let file: string
let imap: FakeImap
let port: number
let engine: MailEngine

beforeEach(async () => {
  dir = tempDir()
  file = join(dir.path, 'mail.db')
  imap = new FakeImap()
  port = await imap.listen()
})

afterEach(async () => {
  await engine.stop()
  await imap.close()
  dir.remove()
})

it('opens a database from version 1 and keeps syncing its password accounts', async () => {
  const db = new Database(file)
  migrate(db, 1)
  expect(db.pragma('user_version', { simple: true })).toBe(1)
  db.prepare(
    `INSERT INTO accounts (email, label, username, provider, color, imap_json, smtp_json, last_sync_at, created_at)
     VALUES ('me@example.org', 'Mine', 'me', 'hostinger', '#123456', ?, NULL, 5, 1)`
  ).run(JSON.stringify({ host: '127.0.0.1', port, secure: false }))
  db.prepare('INSERT INTO credentials VALUES (1, ?)').run(await fakeSecretBox().encrypt('secret'))
  db.exec(`INSERT INTO folders (id, account_id, path, name, role, uidvalidity, last_uid, server_exists, backfill_before)
    VALUES (1, 1, 'INBOX', 'Inbox', 'inbox', '1', 1, 1, 0)`)
  db.exec(`INSERT INTO messages (id, account_id, dedupe_key, subject, from_name, from_address, to_json, cc_json, date, size,
    snippet, has_attachments) VALUES (7, 1, 'k', 'Old mail', '', 'a@b.c', '[]', '[]', 1000, 1, '', 0)`)
  db.exec(`INSERT INTO message_locations VALUES (1, 1, 7, 1000, 0, 0, '')`)
  db.close()

  imap.add('INBOX', { subject: 'Old mail' })
  imap.add('INBOX', { subject: 'New mail' })
  engine = createEngine(file).engine
  expect(engine.listAccounts()).toEqual([
    {
      id: 1, email: 'me@example.org', label: 'Mine', provider: 'hostinger', signIn: 'password', color: '#123456',
      status: 'idle', lastError: null, lastSyncAt: 5, senderName: '', sending: 'no-server', smtp: null
    }
  ])
  expect(list(engine).map((message) => message.id)).toEqual([7])
  engine.start()
  await until(() => subjects(engine).includes('New mail'), 'new mail')
  expect(list(engine).map((message) => message.id)).toContain(7)
})

it('updates a password in place, after checking it, and keeps the mail', async () => {
  imap.add('INBOX')
  engine = createEngine(file).engine
  const { id } = await engine.addAccount(account(port))
  await untilIdle(engine, id)
  const [message] = list(engine)

  imap.password = 'changed'
  imap.dropConnections()
  await until(() => {
    if (statusOf(engine, id) === 'auth-error') return true
    engine.syncNow(id)
    return false
  }, 'the auth error')

  await expect(engine.updatePassword({ accountId: id, password: 'wrong' })).rejects.toThrow(/rejected the login/)
  expect(statusOf(engine, id)).toBe('auth-error')

  imap.add('INBOX', { subject: 'After the update' })
  const updated = await engine.updatePassword({ accountId: id, password: 'changed' })
  expect(JSON.stringify(updated)).not.toContain('changed')
  await until(() => subjects(engine).includes('After the update'), 'new mail')
  expect(list(engine).map((entry) => entry.id)).toContain(message!.id)

  // The new password is what a restart uses.
  await engine.stop()
  imap.add('INBOX', { subject: 'After the restart' })
  engine = createEngine(file).engine
  engine.start()
  await until(() => subjects(engine).includes('After the restart'), 'mail after the restart')
})

it('refuses to update an account that is gone', async () => {
  engine = createEngine(file).engine
  await expect(engine.updatePassword({ accountId: 9, password: 'x' })).rejects.toThrow(/no longer exists/)
})
