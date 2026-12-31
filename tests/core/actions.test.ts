import { join } from 'node:path'
import Database from 'better-sqlite3'
import { ImapFlow } from 'imapflow'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionResult, ActivityEntry, Folder, FolderRole, MessageAction } from '@shared/types'
import { toWritingClient } from '../../src/core/actions/client'
import type { MailEngine } from '../../src/core/engine'
import { imapOptions } from '../../src/core/sync/client'
import { Lock } from '../../src/core/sync/lock'
import { FakeImap, READ_ONLY_COMMANDS, WRITING_COMMANDS, type NewMessage } from './fake-imap'
import { account, createEngine, list, plaintextClient, resync, subjects, tempDir, until, untilIdle } from './helpers'

const USER: ActivityEntry['actor'] = { kind: 'user' }
const FULL = ['MOVE', 'UIDPLUS']

let dir: ReturnType<typeof tempDir>
let file: string
let imap: FakeImap
let port: number
let engine: MailEngine
let events: ReturnType<typeof createEngine>['events']
let accountId: number
const others: FakeImap[] = []

beforeEach(async () => {
  dir = tempDir()
  file = join(dir.path, 'mail.db')
  imap = new FakeImap()
  imap.capabilities = FULL
  port = await imap.listen()
})

afterEach(async () => {
  await engine?.stop()
  await imap.close()
  await Promise.all(others.map((server) => server.close()))
  dir.remove()
  // Whatever a test did: nothing that deletes for good, copies or rewrites all flags.
  for (const server of [imap, ...others.splice(0)]) assertSafe(server)
})

const nameOf = (command: string): string => /^(UID \w+|\w+)/.exec(command)![0]

function assertSafe(server: FakeImap): void {
  expect(server.commands.map(nameOf).filter((name) => !WRITING_COMMANDS.has(name))).toEqual([])
  const stores = server.commands.filter((command) => command.startsWith('UID STORE'))
  expect(stores.filter((command) => !/^UID STORE [\d,:]+ [+-]FLAGS \(\\(Seen|Flagged)\)$/.test(command))).toEqual([])
  expect(server.commands.join('\n')).not.toMatch(/\\Deleted|EXPUNGE|UID COPY|^CLOSE/m)
}

async function begin(options: Parameters<typeof createEngine>[1] = {}): Promise<void> {
  ;({ engine, events } = createEngine(file, options))
  accountId = (await engine.addAccount(account(port))).id
  await untilIdle(engine, accountId)
}

const folder = (role: FolderRole | string): Folder =>
  engine.listFolders().find((entry) => entry.accountId === accountId && (entry.role === role || entry.path === role))!
const inFolder = (role: FolderRole | string): string[] => subjects(engine, { kind: 'folder', folderId: folder(role).id })
const idOf = (subject: string): number => {
  const db = new Database(file, { readonly: true })
  const id = db.prepare('SELECT id FROM messages WHERE subject = ?').pluck().get(subject) as number
  db.close()
  return id
}
const act = (subject: string | string[], action: MessageAction): Promise<ActionResult> =>
  engine.applyAction({ messageIds: [subject].flat().map(idOf), action }, USER)
const on = (path: string, server = imap): string[] => server.mailboxes.get(path)!.messages.map((entry) => entry.subject)
const flagsOn = (path: string, uid = 1): string[] =>
  [...imap.mailboxes.get(path)!.messages.find((entry) => entry.uid === uid)!.flags].sort()
const writes = (): string[] => imap.commands.filter((command) => /^UID (STORE|MOVE)/.test(command))

/** The local state, to prove that a sync has nothing left to correct. */
function snapshot(): unknown {
  const db = new Database(file, { readonly: true })
  const rows = db.prepare('SELECT folder_id, uid, message_id, seen, flagged FROM message_locations ORDER BY 1, 2').all()
  db.close()
  return rows
}

describe('flags', () => {
  it('marks, stars and undoes with single flags, and leaves other flags alone', async () => {
    imap.add('INBOX', { flags: ['\\Answered'] })
    await begin()
    const read = await act('Message 1', { kind: 'mark-read' })
    expect(read).toEqual({ activityId: expect.any(Number), changed: 1, failed: [] })
    expect(list(engine)[0]!.seen).toBe(true)
    expect(folder('inbox').unread).toBe(0)
    await act('Message 1', { kind: 'star' })
    expect(flagsOn('INBOX')).toEqual(['\\Answered', '\\Flagged', '\\Seen'])
    expect(writes()).toEqual(['UID STORE 1 +FLAGS (\\Seen)', 'UID STORE 1 +FLAGS (\\Flagged)'])
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(['messages-changed', 'folders-changed', 'activity-changed']))

    const before = snapshot()
    await resync(engine, accountId)
    expect(snapshot()).toEqual(before)

    expect(await engine.undoAction(read.activityId!, USER)).toMatchObject({ changed: 1, failed: [] })
    expect(flagsOn('INBOX')).toEqual(['\\Answered', '\\Flagged'])
    await act('Message 1', { kind: 'unstar' })
    await act('Message 1', { kind: 'mark-read' })
    await act('Message 1', { kind: 'mark-unread' })
    expect(flagsOn('INBOX')).toEqual(['\\Answered'])
    expect(list(engine)[0]).toMatchObject({ seen: false, flagged: false })
  })

  it('does not count or undo what was already so, even when only the server knew', async () => {
    imap.add('INBOX')
    imap.add('INBOX')
    await begin()
    imap.setFlags('INBOX', 1, ['\\Seen'])
    const both = await act(['Message 1', 'Message 2'], { kind: 'mark-read' })
    expect(both.changed).toBe(1)
    expect(list(engine).every((message) => message.seen)).toBe(true)
    expect(engine.listActivity()[0]).toMatchObject({ count: 1, subjects: ['Message 2'] })
    await engine.undoAction(both.activityId!, USER)
    expect([flagsOn('INBOX', 1), flagsOn('INBOX', 2)]).toEqual([['\\Seen'], []])

    const nothing = await act('Message 1', { kind: 'mark-read' })
    expect(nothing).toEqual({ activityId: null, changed: 0, failed: [] })
    expect(engine.listActivity()).toHaveLength(1)
  })

  it('does not mark a mail as read by opening it', async () => {
    imap.add('INBOX')
    await begin()
    await engine.getMessage(idOf('Message 1'))
    expect(flagsOn('INBOX')).toEqual([])
    expect(imap.commands.map(nameOf).filter((name) => !READ_ONLY_COMMANDS.has(name))).toEqual([])
  })

  it('finds out what happened when the answer to a change is lost', async () => {
    imap.add('INBOX')
    imap.add('INBOX')
    await begin()
    imap.cut = { command: 'UID STORE', when: 'after' }
    expect(await act('Message 1', { kind: 'star' })).toMatchObject({ changed: 1, failed: [] })
    imap.cut = { command: 'UID STORE', when: 'before' }
    const result = await act('Message 2', { kind: 'star' })
    expect(result).toMatchObject({ activityId: null, changed: 0 })
    expect(result.failed[0]!.error).toMatch(/connection/)
    expect(flagsOn('INBOX', 2)).toEqual([])
  })
})

describe.each([
  ['tagged COPYUID', 'tagged', FULL],
  ['untagged COPYUID', 'untagged', FULL],
  ['no COPYUID', 'none', ['MOVE']],
  ['CONDSTORE and QRESYNC', 'tagged', [...FULL, 'CONDSTORE', 'QRESYNC']]
] as const)('moves with %s', (_name, copyUid, capabilities) => {
  beforeEach(() => {
    imap.capabilities = [...capabilities]
    imap.copyUid = copyUid
    imap.addMailbox('Archive', '\\Archive')
    imap.addMailbox('Trash', '\\Trash')
    imap.addMailbox('Projects')
    imap.add('INBOX', { flags: ['\\Seen'] })
    imap.add('INBOX')
    imap.add('Trash', { subject: 'Old trash' })
  })

  it.each<[string, (id: number) => MessageAction]>([
    ['Archive', () => ({ kind: 'archive' })],
    ['Trash', () => ({ kind: 'trash' })],
    ['Projects', (folderId) => ({ kind: 'move', folderId })]
  ])('moves to %s and back, and agrees with the next sync', async (path, action) => {
    await begin()
    const id = idOf('Message 1')
    await engine.getMessage(id)
    const result = await act('Message 1', action(folder(path).id))
    expect(result).toMatchObject({ changed: 1, failed: [] })
    expect(on('INBOX')).toEqual(['Message 2'])
    expect(on(path)).toContain('Message 1')
    expect(subjects(engine)).toEqual(['Message 2'])
    expect(inFolder(path)).toContain('Message 1')

    const before = snapshot()
    await resync(engine, accountId)
    expect(snapshot()).toEqual(before)
    expect(idOf('Message 1')).toBe(id)
    expect((await engine.getMessage(id)).seen).toBe(true)

    expect(await engine.undoAction(result.activityId!, USER)).toMatchObject({ changed: 1, failed: [] })
    expect(on('INBOX').sort()).toEqual(['Message 1', 'Message 2'])
    expect(on('Trash')).toEqual(['Old trash'])
    expect(subjects(engine)).toEqual(['Message 2', 'Message 1'])
    expect(list(engine)[1]).toMatchObject({ id, seen: true })
    const after = snapshot()
    await resync(engine, accountId)
    expect(snapshot()).toEqual(after)
    expect(engine.listActivity()[0]).toMatchObject({ canUndo: false, undone: true })
    await expect(engine.undoAction(result.activityId!, USER)).rejects.toThrow(/already undone/)
  })
})

describe('moves', () => {
  const standard = (): void => {
    imap.addMailbox('Archive', '\\Archive')
    imap.addMailbox('Trash', '\\Trash')
    imap.addMailbox('Projects')
  }

  it.each([[[]], [['UIDPLUS']]])('refuses without MOVE (%j) and sends nothing', async (capabilities) => {
    imap.capabilities = capabilities
    standard()
    imap.add('INBOX', { flags: ['\\Deleted'], subject: 'Marked elsewhere' })
    imap.add('INBOX')
    await begin()
    const result = await act('Message 2', { kind: 'trash' })
    expect(result).toMatchObject({ activityId: null, changed: 0 })
    expect(result.failed[0]!.error).toMatch(/cannot move messages safely/)
    expect(on('INBOX')).toEqual(['Marked elsewhere', 'Message 2'])
    expect(writes()).toEqual([])
    expect(await act('Message 2', { kind: 'star' })).toMatchObject({ changed: 1 })
  })

  it('says why when there is no archive or trash folder', async () => {
    imap.add('INBOX')
    await begin()
    expect((await act('Message 1', { kind: 'archive' })).failed[0]!.error).toMatch(/no archive folder/)
    expect((await act('Message 1', { kind: 'trash' })).failed[0]!.error).toMatch(/no trash folder/)
    expect(imap.mailboxes.size).toBe(1)
  })

  it('keeps the message when the server refuses, and reports a partly done move', async () => {
    standard()
    imap.add('INBOX')
    imap.add('INBOX')
    await begin()
    imap.refuse = 'UID MOVE'
    const refused = await act('Message 1', { kind: 'trash' })
    expect(refused.failed[0]!.error).toMatch(/refused/)
    expect(subjects(engine)).toHaveLength(2)
    imap.refuse = null
    imap.partialMove = true
    const partial = await act(['Message 1', 'Message 2'], { kind: 'trash' })
    expect(partial).toMatchObject({ changed: 1, failed: [{ messageId: idOf('Message 2') }] })
    expect(subjects(engine)).toEqual(['Message 2'])
    imap.partialMove = false
    await engine.undoAction(partial.activityId!, USER)
    expect(on('INBOX').sort()).toEqual(['Message 1', 'Message 2'])
  })

  it.each(['before', 'after'] as const)('settles a move whose connection is lost %s it is done', async (when) => {
    standard()
    imap.add('INBOX')
    await begin()
    imap.cut = { command: 'UID MOVE', when }
    const result = await act('Message 1', { kind: 'archive' })
    expect(result.changed).toBe(when === 'after' ? 1 : 0)
    expect(result.failed).toHaveLength(when === 'after' ? 0 : 1)
    expect(on('Archive')).toEqual(when === 'after' ? ['Message 1'] : [])
    expect(inFolder('archive')).toEqual(on('Archive'))
    expect(imap.commands.filter((command) => command.startsWith('UID MOVE'))).toHaveLength(1)
  })

  it('gives up on a silent server and says that the result is unknown', async () => {
    standard()
    imap.add('INBOX')
    await begin({ actionTimeouts: { commandMs: 100 } })
    imap.ignore = 'UID MOVE'
    const result = await act('Message 1', { kind: 'archive' })
    expect(result).toMatchObject({ changed: 0 })
    expect(result.failed[0]!.error).toMatch(/took too long/)
  })

  it('refuses after a UIDVALIDITY change and syncs again', async () => {
    standard()
    imap.add('INBOX', { subject: 'First' })
    await begin()
    const box = imap.mailboxes.get('INBOX')!
    box.uidValidity = 2
    box.messages = []
    box.uidNext = 1
    imap.add('INBOX', { subject: 'Somebody else', messageId: '<else@example.org>' })
    for (const action of [{ kind: 'trash' }, { kind: 'mark-read' }] as MessageAction[]) {
      if (subjects(engine).includes('Somebody else')) break
      const result = await act('First', action)
      expect(result.failed[0]!.error).toMatch(/replaced on the server|moved or deleted/)
    }
    expect(writes()).toEqual([])
    await until(() => subjects(engine).join() === 'Somebody else', 'the sync')
  })

  it('reports a message that is gone, and a folder that is read-only', async () => {
    standard()
    imap.add('INBOX')
    imap.add('INBOX')
    imap.add('Projects', { subject: 'Shared' })
    await begin()
    imap.expunge('INBOX', 1)
    imap.locked.add('Projects')
    const result = await act(['Message 1', 'Message 2', 'Shared'], { kind: 'star' })
    expect(result.changed).toBe(1)
    expect(result.failed.map(({ error }) => error).sort()).toEqual([
      expect.stringMatching(/does not allow changes/),
      expect.stringMatching(/moved or deleted/)
    ])
    await until(() => !subjects(engine).includes('Message 1'), 'the sync')
  })

  it('trashes every copy, archives only the inbox copy, and leaves mail in the trash alone', async () => {
    standard()
    const shared: NewMessage = { messageId: '<same@example.org>', date: new Date('2026-02-01T10:00:00Z') }
    for (const subject of ['A', 'B']) {
      const message = { ...shared, subject, messageId: `<${subject}@example.org>` }
      imap.add('INBOX', message)
      imap.add('INBOX', message)
      imap.add('Projects', message)
    }
    await begin()
    const trashed = await act('A', { kind: 'trash' })
    expect(trashed.changed).toBe(1)
    expect(on('Trash')).toEqual(['A', 'A', 'A'])
    expect(await act('A', { kind: 'trash' })).toEqual({ activityId: null, changed: 0, failed: [] })

    await act('B', { kind: 'archive' })
    expect(on('Archive')).toEqual(['B', 'B'])
    expect(on('Projects')).toEqual(['B'])
    expect(await act('B', { kind: 'archive' })).toMatchObject({ changed: 0, failed: [] })

    expect(await engine.undoAction(trashed.activityId!, USER)).toMatchObject({ changed: 1, failed: [] })
    expect(on('INBOX')).toEqual(['A', 'A'])
    expect(on('Projects')).toEqual(['B', 'A'])
    expect(on('Trash')).toEqual([])
  })

  it('is not fooled by another mail with the same Message-ID', async () => {
    imap.copyUid = 'none'
    standard()
    const messageId = '<copied@example.org>'
    imap.add('INBOX', { subject: 'Real', messageId })
    imap.add('Trash', { subject: 'Fake', messageId, from: 'eve@example.org' })
    imap.add('INBOX', { subject: 'No ID', messageId: null })
    await begin()
    const result = await act(['Real', 'No ID'], { kind: 'trash' })
    imap.add('Trash', { subject: 'Fake 2', messageId, from: 'eve@example.org' })
    expect(await engine.undoAction(result.activityId!, USER)).toMatchObject({ changed: 2, failed: [] })
    expect(on('INBOX').sort()).toEqual(['No ID', 'Real'])
    expect(on('Trash')).toEqual(['Fake', 'Fake 2'])
  })

  it('undoes what it can, says what it cannot, and keeps that open', async () => {
    standard()
    imap.add('INBOX')
    imap.add('INBOX')
    await begin()
    const result = await act(['Message 1', 'Message 2'], { kind: 'trash' })
    const lost = imap.mailboxes.get('Trash')!.messages.find((entry) => entry.subject === 'Message 1')!
    imap.expunge('Trash', lost.uid)
    const undo = await engine.undoAction(result.activityId!, USER)
    expect(undo).toMatchObject({ changed: 1, failed: [{ messageId: idOf('Message 1') }] })
    expect(undo.failed[0]!.error).toMatch(/no longer in/)
    expect(engine.listActivity()[0]).toMatchObject({ canUndo: true, undone: false })
    expect(on('INBOX')).toEqual(['Message 2'])
  })

  it('undoes after a restart, and follows a flag to where the message was moved', async () => {
    standard()
    imap.add('INBOX')
    await begin()
    const star = await act('Message 1', { kind: 'star' })
    const move = await act('Message 1', { kind: 'archive' })
    await engine.stop()
    ;({ engine, events } = createEngine(file))
    engine.start()
    await engine.undoAction(star.activityId!, USER)
    expect(flagsOn('Archive')).toEqual([])
    await engine.undoAction(move.activityId!, USER)
    expect(on('INBOX')).toEqual(['Message 1'])
  })

  it('moves only within one account', async () => {
    standard()
    imap.add('INBOX')
    await begin()
    const second = await engine.addAccount(account(port, { email: 'two@example.org' }))
    await untilIdle(engine, second.id)
    const foreign = engine.listFolders().find((entry) => entry.accountId === second.id && entry.path === 'Projects')!
    const result = await act('Message 1', { kind: 'move', folderId: foreign.id })
    expect(result.failed[0]!.error).toMatch(/its own account/)
    await expect(act('Message 1', { kind: 'move', folderId: 999 })).rejects.toThrow(/folder no longer exists/)
    expect(writes()).toEqual([])
  })
})

describe('Gmail', () => {
  beforeEach(() => {
    imap.capabilities = ['X-GM-EXT-1', 'CONDSTORE', ...FULL]
    imap.addMailbox('[Gmail]/All Mail', '\\All')
    imap.addMailbox('[Gmail]/Trash', '\\Trash')
    imap.addMailbox('Work')
    imap.addMailbox('Home')
    const mail = { gmailId: '777', messageId: '<g@example.org>', subject: 'Mail' }
    for (const path of ['INBOX', 'Work', '[Gmail]/All Mail']) imap.add(path, mail)
    imap.add('[Gmail]/All Mail', { gmailId: '888', subject: 'Archived' })
  })

  const agrees = async (): Promise<void> => {
    const before = snapshot()
    await resync(engine, accountId)
    expect(snapshot()).toEqual(before)
  }

  it('archives out of the inbox only, and back', async () => {
    await begin()
    const result = await act('Mail', { kind: 'archive' })
    expect(result).toMatchObject({ changed: 1, failed: [] })
    expect([on('INBOX'), on('Work'), on('[Gmail]/All Mail')]).toEqual([[], ['Mail'], ['Mail', 'Archived']])
    expect(subjects(engine)).toEqual([])
    await agrees()
    expect(await act('Mail', { kind: 'archive' })).toMatchObject({ changed: 0, failed: [] })
    await engine.undoAction(result.activityId!, USER)
    expect(on('INBOX')).toEqual(['Mail'])
    expect(on('[Gmail]/All Mail')).toEqual(['Mail', 'Archived'])
    await agrees()
  })

  it('changes a flag once for all labels', async () => {
    await begin()
    const result = await act('Mail', { kind: 'star' })
    expect(writes()).toHaveLength(1)
    await agrees()
    await engine.undoAction(result.activityId!, USER)
    expect(flagsOn('Work')).toEqual([])
    await agrees()
  })

  it('adds a label to archived mail without losing it, and takes it off again', async () => {
    await begin()
    const result = await act('Archived', { kind: 'move', folderId: folder('Home').id })
    expect([on('Home'), on('[Gmail]/All Mail')]).toEqual([['Archived'], ['Mail', 'Archived']])
    await agrees()
    await engine.undoAction(result.activityId!, USER)
    expect([on('Home'), on('[Gmail]/All Mail')]).toEqual([[], ['Mail', 'Archived']])
    await agrees()
  })

  it.each([false, true])('restores a trashed mail with its labels (Gmail forgets them: %s)', async (forgets) => {
    imap.forgetLabels = forgets
    await begin()
    const result = await act('Mail', { kind: 'trash' })
    expect([on('INBOX'), on('Work'), on('[Gmail]/All Mail'), on('[Gmail]/Trash')]).toEqual([[], [], ['Archived'], ['Mail']])
    expect([inFolder('Work'), inFolder('all'), inFolder('trash')]).toEqual([[], ['Archived'], ['Mail']])
    await agrees()
    expect(await engine.undoAction(result.activityId!, USER)).toMatchObject({ changed: 1, failed: [] })
    expect([on('INBOX'), on('Work'), on('[Gmail]/Trash')]).toEqual([['Mail'], ['Mail'], []])
    await until(() => inFolder('all').includes('Mail'), 'All Mail')
    await agrees()
  })

  it('says so when All Mail is hidden', async () => {
    imap.mailboxes.delete('[Gmail]/All Mail')
    await begin()
    expect((await act('Mail', { kind: 'archive' })).failed[0]!.error).toMatch(/All Mail/)
  })
})

describe('accounts and sync', () => {
  it('works with the other accounts when one fails, and logs one entry', async () => {
    const broken = new FakeImap()
    others.push(broken)
    broken.add('INBOX', { subject: 'Broken' })
    imap.add('INBOX', { subject: 'Fine' })
    const brokenPort = await broken.listen()
    await begin()
    const bad = await engine.addAccount(account(brokenPort, { email: 'bad@example.org' }))
    await untilIdle(engine, bad.id)
    broken.password = 'changed'
    broken.dropConnections()
    const result = await act(['Broken', 'Fine'], { kind: 'mark-read' })
    expect(result).toMatchObject({ changed: 1, failed: [{ messageId: idOf('Broken'), error: expect.stringMatching(/rejected the login/) }] })
    expect(flagsOn('INBOX')).toEqual(['\\Seen'])
    expect(engine.listActivity()).toHaveLength(1)
  })

  it('gets in between the batches of a long sync without losing or repeating mail', async () => {
    imap.addMailbox('Trash', '\\Trash')
    for (let i = 0; i < 60; i++) imap.add('INBOX')
    ;({ engine, events } = createEngine(file, { config: { firstSyncSize: 60, batchSize: 5 } }))
    accountId = (await engine.addAccount(account(port))).id
    await until(() => list(engine).length > 0, 'the first batch')
    const result = await act('Message 60', { kind: 'trash' })
    expect(result).toMatchObject({ changed: 1, failed: [] })
    expect(list(engine).length).toBeLessThan(59)
    await untilIdle(engine, accountId)
    expect(new Set(subjects(engine)).size).toBe(59)
    expect(subjects(engine)).not.toContain('Message 60')
    expect(inFolder('trash')).toEqual(['Message 60'])
  })

  it('never opens a mailbox for writing to sync or read', async () => {
    imap.add('INBOX')
    imap.add('INBOX')
    await begin()
    await engine.getMessage(idOf('Message 1'))
    await act('Message 1', { kind: 'star' })
    const from = imap.commands.length
    imap.add('INBOX')
    await resync(engine, accountId)
    await engine.getMessage(idOf('Message 2'))
    expect(imap.commands.slice(from).map(nameOf).filter((name) => !READ_ONLY_COMMANDS.has(name))).toEqual([])
  })

  it('works like Exchange: XOAUTH2 server without the newer extensions', async () => {
    imap.capabilities = []
    imap.accessTokens = new Set(['token'])
    imap.addMailbox('Deleted Items')
    imap.add('INBOX')
    ;({ engine, events } = createEngine(file, {
      createClient: ({ server, username }) =>
        plaintextClient({ server, username, accessToken: 'token', expiresAt: Date.now() + 3_600_000 })
    }))
    accountId = (await engine.addAccount(account(port))).id
    await untilIdle(engine, accountId)
    const result = await act('Message 1', { kind: 'trash' })
    expect(on('Deleted Items')).toEqual(['Message 1'])
    await engine.undoAction(result.activityId!, USER)
    expect(on('INBOX')).toEqual(['Message 1'])
  })
})

describe('activity log', () => {
  it('names who did what, and lets an agent undo only its own changes', async () => {
    imap.addMailbox('Projects')
    imap.add('INBOX')
    await begin()
    const messageIds = [idOf('Message 1')]
    const agent: ActivityEntry['actor'] = { kind: 'agent', label: 'Helper' }
    const mine = await engine.applyAction({ messageIds, action: { kind: 'star' } }, USER)
    const its = await engine.applyAction({ messageIds, action: { kind: 'move', folderId: folder('Projects').id } }, agent)
    expect(engine.listActivity()).toMatchObject([
      { actor: agent, action: 'move', target: 'Projects', count: 1, subjects: ['Message 1'], canUndo: true, undone: false },
      { actor: USER, action: 'star', target: null }
    ])
    await expect(engine.undoAction(mine.activityId!, agent)).rejects.toThrow(/only undo its own/)
    expect(await engine.undoAction(its.activityId!, agent)).toMatchObject({ changed: 1 })
    await expect(engine.undoAction(999, USER)).rejects.toThrow(/no longer in the activity log/)
  })

  it('forgets old entries and those of a removed account', async () => {
    imap.add('INBOX')
    await begin()
    await act('Message 1', { kind: 'star' })
    engine.database.prepare('UPDATE activity SET at = 1').run()
    await act('Message 1', { kind: 'unstar' })
    expect(engine.listActivity().map((entry) => entry.action)).toEqual(['unstar'])
    await engine.removeAccount(accountId)
    expect(engine.listActivity()).toEqual([])
  })
})

describe('the writing client', () => {
  it('adds mail to the Sent folder only', async () => {
    const append = vi.fn(async () => ({ destination: 'Sent' }))
    const client = toWritingClient({ usable: true, close: () => {}, append } as never, 1000)
    for (const role of ['inbox', 'drafts', 'archive', 'other'] as const) {
      await expect(client.appendSentCopy({ path: 'Sent', role }, Buffer.from('x'))).rejects.toThrow()
    }
    expect(append).not.toHaveBeenCalled()
    await client.appendSentCopy({ path: 'Sent', role: 'sent' }, Buffer.from('x'))
    expect(append).toHaveBeenCalledWith('Sent', Buffer.from('x'), ['\\Seen'])
  })

  it('has nothing that could delete or copy mail, or add any but a sent one', () => {
    const real = new ImapFlow(imapOptions({ server: { host: 'localhost', port: 1, secure: true }, username: 'a', password: 'b' }))
    expect(Object.keys(toWritingClient(real, 1000)).sort()).toEqual([
      'addFlag', 'appendSentCopy', 'canMove', 'close', 'connect', 'isGmail', 'move', 'openForReading', 'openForWriting', 'reader', 'removeFlag', 'usable'
    ])
  })
})

describe('the lock', () => {
  it('serves in order and drops whoever stops waiting', async () => {
    const lock = new Lock()
    const first = await lock.acquire()
    const impatient = lock.acquire(5)
    const order: string[] = []
    const patient = lock.acquire().then((release) => {
      order.push('patient')
      release()
    })
    await expect(impatient).rejects.toThrow()
    expect(lock.contended).toBe(true)
    first()
    first()
    await patient
    ;(await lock.acquire(5))()
    expect(order).toEqual(['patient'])
  })
})
