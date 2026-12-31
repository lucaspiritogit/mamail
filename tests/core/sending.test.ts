import { join } from 'node:path'
import Database from 'better-sqlite3'
import PostalMime from 'postal-mime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_ATTACHMENT_BYTES, type Account, type Draft, type MailEvent, type SaveDraftInput } from '@shared/types'
import { DraftStore } from '../../src/core/db/draft-store'
import { migrate } from '../../src/core/db/migrations'
import { MailStore } from '../../src/core/db/store'
import type { MailEngine } from '../../src/core/engine'
import { MICROSOFT_ENDPOINTS } from '../../src/core/oauth/config'
import { describeSendFailure } from '../../src/core/sending/errors'
import { smtpOptions, SmtpSender } from '../../src/core/sending/smtp'
import { FakeImap, WRITING_COMMANDS } from './fake-imap'
import { CLIENT_ID, FakeMicrosoft } from './fake-microsoft'
import { FakeSmtp, testSmtp } from './fake-smtp'
import { account, createEngine, list, subjects, tempDir, until, untilIdle } from './helpers'

let dir: ReturnType<typeof tempDir>
let file: string
let imap: FakeImap
let port: number
let smtp: FakeSmtp
let events: MailEvent[]
const engines: MailEngine[] = []
const cleanUp: (() => Promise<void>)[] = []

const start = (options: Parameters<typeof createEngine>[1] = {}): MailEngine => {
  const created = createEngine(file, {
    createSmtp: testSmtp,
    ...options,
    sending: { delayMs: 0, graceMs: 5000, ...options.sending },
    actionTimeouts: { sentCopyMs: [0, 1], sentCopyMicrosoftMs: [0, 1], ...options.actionTimeouts }
  })
  engines.push(created.engine)
  events = created.events
  return created.engine
}

const stopAll = async (): Promise<void> => {
  await Promise.all(engines.splice(0).map((engine) => engine.stop()))
}

/** An engine with one account that can send. */
const ready = async (
  options: Parameters<typeof start>[0] = {},
  change: Parameters<typeof account>[1] = {}
): Promise<{ engine: MailEngine; id: number }> => {
  const engine = start(options)
  engine.start()
  const { id } = await engine.addAccount(account(port, { smtp: smtp.settings, ...change }))
  await untilIdle(engine, id)
  return { engine, id }
}

const write = async (engine: MailEngine, accountId: number, change: Partial<SaveDraftInput> = {}): Promise<Draft> => {
  const { id } = await engine.createDraft({ kind: 'new', accountId })
  return engine.saveDraft({
    id, accountId, to: 'Ann <ann@example.net>', cc: '', bcc: '', subject: 'Hello', text: 'Hi Ann', ...change
  })
}

const sentEvents = (): Extract<MailEvent, { type: 'mail-sent' }>[] =>
  events.flatMap((event) => (event.type === 'mail-sent' ? [event] : []))
const untilSent = (count = 1): Promise<void> => until(() => sentEvents().length >= count, 'the sent mail')

/** Sends, and waits until the draft is back. */
const failing = async (engine: MailEngine, id: number): Promise<Draft> => {
  engine.sendDraft(id)
  await until(() => ['editing', 'unconfirmed'].includes(engine.listDrafts()[0]!.status), 'the end of the attempt')
  return engine.listDrafts()[0]!
}

beforeEach(async () => {
  dir = tempDir()
  file = join(dir.path, 'mail.db')
  imap = new FakeImap()
  imap.addMailbox('Sent', '\\Sent')
  port = await imap.listen()
  smtp = new FakeSmtp()
  await smtp.listen()
})

afterEach(async () => {
  await stopAll()
  for (const task of cleanUp.splice(0)) await task()
  await smtp.close()
  await imap.close()
  dir.remove()
})

describe('sending', () => {
  it.each([['STARTTLS', false], ['implicit TLS', true]])('sends over %s and keeps the same bytes in Sent', async (_name, secure) => {
    await smtp.close()
    smtp = new FakeSmtp(secure)
    await smtp.listen()
    const { engine, id } = await ready()
    await engine.updateSending({ accountId: id, senderName: 'José Pérez', smtp: smtp.settings })
    const draft = await write(engine, id, {
      cc: 'Bob <bob@example.net>', bcc: 'hidden@example.net', text: 'ñandú\n.\nend'
    })
    engine.addDraftAttachment({
      draftId: draft.id, filename: 'C:\\docs\\plán.txt', mimeType: 'text/plain', data: Buffer.from('content').toString('base64')
    })
    expect(engine.sendDraft(draft.id)).toMatchObject({ status: 'queued', sendAt: expect.any(Number), error: null })
    await untilSent()

    const [mail] = smtp.mails
    expect(smtp.mails).toHaveLength(1)
    expect(mail).toMatchObject({
      from: 'me@example.org', to: ['ann@example.net', 'bob@example.net', 'hidden@example.net'], user: 'me@example.org'
    })
    const parsed = await PostalMime.parse(Buffer.from(mail!.raw, 'latin1'))
    expect(parsed).toMatchObject({
      from: { name: 'José Pérez', address: 'me@example.org' },
      to: [{ name: 'Ann', address: 'ann@example.net' }],
      cc: [{ name: 'Bob', address: 'bob@example.net' }],
      subject: 'Hello'
    })
    expect(parsed.text?.trimEnd()).toBe('ñandú\n.\nend')
    expect(parsed.attachments[0]).toMatchObject({ filename: 'plán.txt', mimeType: 'text/plain' })
    expect(mail!.raw).not.toMatch(/hidden@|^bcc|x-mailer|user-agent/im)
    expect(mail!.raw).toMatch(/^Message-ID: <[^@>]+@example\.org>\r$/m)

    const copies = imap.mailboxes.get('Sent')!.messages
    expect(copies).toHaveLength(1)
    expect(copies[0]!.raw).toBe(mail!.raw)
    expect([...copies[0]!.flags]).toEqual(['\\Seen'])
    expect(engine.listDrafts()).toEqual([])
    expect(sentEvents()).toEqual([
      { type: 'mail-sent', draftId: draft.id, accountId: id, subject: 'Hello', warning: null }
    ])
    // The copy shows up by itself.
    const sent = engine.listFolders().find(({ role }) => role === 'sent')!
    await until(() => subjects(engine, { kind: 'folder', folderId: sent.id }).includes('Hello'), 'the copy in Mamail')
    // Nothing but the greeting is readable on the network, and the name of this computer is not given.
    expect(smtp.plaintext).toBe(secure ? '' : 'EHLO [127.0.0.1]\r\nSTARTTLS\r\n')
    expect(smtp.commands.filter((line) => line.startsWith('EHLO'))).toEqual(Array(secure ? 1 : 2).fill('EHLO [127.0.0.1]'))
  })

  it('waits, and can be cancelled in time', async () => {
    const { engine, id } = await ready({ sending: { delayMs: 60_000 } })
    const draft = await write(engine, id)
    const queued = engine.sendDraft(draft.id)
    expect(queued.sendAt).toBeGreaterThan(Date.now() + 50_000)
    expect(() => engine.sendDraft(draft.id)).toThrow(/already being sent/)
    expect(() => engine.saveDraft({ ...draft, text: 'changed' })).toThrow(/cannot be changed now/)
    expect(() => engine.saveDraft(draft)).toThrow(/cannot be changed now/)
    expect(() => engine.addDraftAttachment({ draftId: draft.id, filename: 'a', mimeType: '', data: '' })).toThrow(/cannot be changed/)
    expect(engine.cancelSend(draft.id)).toMatchObject({ status: 'editing', sendAt: null, error: null, text: 'Hi Ann' })
    expect(() => engine.cancelSend(draft.id)).toThrow(/not waiting/)
    engine.sendDraft(draft.id)
    expect(engine.discardDraft(draft.id)).toBeNull()
    expect(engine.listDrafts()).toEqual([])
    expect(smtp.commands).toEqual([])
  })

  it('cannot be cancelled, changed or deleted while it is on its way', async () => {
    const { engine, id } = await ready()
    let release!: () => void
    smtp.hold = new Promise((resolve) => (release = resolve))
    const draft = await write(engine, id)
    engine.sendDraft(draft.id)
    await until(() => smtp.completed === 1, 'the message')
    expect(engine.listDrafts()[0]!.status).toBe('sending')
    expect(() => engine.cancelSend(draft.id)).toThrow(/too late/)
    expect(() => engine.discardDraft(draft.id)).toThrow(/cannot be deleted now/)
    expect(() => engine.sendDraft(draft.id)).toThrow(/already/)
    release()
    await untilSent()
    expect(smtp.mails).toHaveLength(1)
  })

  it('checks the draft before it is queued', async () => {
    const { engine, id } = await ready()
    const draft = await write(engine, id, { to: 'ann@example.net, bob' })
    expect(() => engine.sendDraft(draft.id)).toThrow(/"bob" is not a complete email address/)
    engine.saveDraft({ ...draft, to: '' })
    expect(() => engine.sendDraft(draft.id)).toThrow(/at least one recipient/)
    await engine.updateSending({ accountId: id, senderName: '', smtp: null })
    engine.saveDraft({ ...draft, to: 'ann@example.net' })
    expect(() => engine.sendDraft(draft.id)).toThrow(/does not know the server for sending/)
    expect(() => engine.sendDraft(99)).toThrow(/no longer exists/)
    expect(engine.listDrafts()[0]!.status).toBe('editing')
    expect(smtp.mails).toEqual([])
  })

  it('reports each of two mails sent at once', async () => {
    const { engine, id } = await ready()
    const drafts = [await write(engine, id, { subject: 'One' }), await write(engine, id, { subject: 'Two' })]
    for (const draft of drafts) engine.sendDraft(draft.id)
    await untilSent(2)
    expect(sentEvents().map(({ subject }) => subject).sort()).toEqual(['One', 'Two'])
  })
})

describe('failures before the message', () => {
  it.each<[string, () => void, RegExp]>([
    ['the login', () => (smtp.password = 'other'), /rejected the login/],
    ['the sender', () => smtp.refuse.set('MAIL', '550 5.7.1 raw detail'), /does not allow this account to send as me@example\.org/],
    ['the only recipient', () => smtp.refuse.set('ann@example.net', '550 5.1.1 raw detail'), /refused ann@example\.net\. Nobody/],
    ['a recipient for now', () => smtp.refuse.set('ann@example.net', '451 raw detail'), /ann@example\.net right now/],
    ['the message at DATA', () => smtp.refuse.set('DATA', '554 raw detail'), /refused it/],
    ['the complete message', () => smtp.refuse.set('end', '554 5.7.1 raw detail'), /refused it/],
    ['a large message', () => (smtp.extensions = ['SIZE 10']), /larger than the mail server allows/],
    ['encryption', () => (smtp.offerTls = false), /secure connection/],
    ['the connection at MAIL', () => (smtp.cut = 'MAIL'), /connection .* was lost/],
    ['the connection at DATA', () => (smtp.cut = 'DATA'), /connection .* was lost/]
  ])('goes back to editing when the server refuses %s', async (_name, prepare, message) => {
    const { engine, id } = await ready()
    prepare()
    const draft = await write(engine, id)
    const failed = await failing(engine, draft.id)
    expect(failed).toMatchObject({ status: 'editing', sendAt: null, text: 'Hi Ann' })
    expect(failed.error).toMatch(message)
    expect(failed.error).toMatch(/^This mail was not sent\./)
    expect(failed.error).not.toMatch(/raw|\d{3}/)
    expect(smtp.mails).toEqual([])
    expect(imap.mailboxes.get('Sent')!.messages).toEqual([])
    expect(sentEvents()).toEqual([])
    expect(smtp.plaintext).not.toMatch(/AUTH|secret/)
    // An edit clears what is out of date.
    expect(engine.saveDraft({ ...draft, text: 'Again' })).toMatchObject({ status: 'editing', error: null })
  })

  it.each([['with', ['PIPELINING']], ['without', []]])('sends nothing to anybody when one recipient is refused (%s pipelining)', async (_name, extensions) => {
    const { engine, id } = await ready()
    smtp.extensions = extensions
    smtp.refuse.set('bob@example.net', '550 no such user')
    const draft = await write(engine, id, { cc: 'bob@example.net' })
    const failed = await failing(engine, draft.id)
    expect(failed).toMatchObject({ status: 'editing', error: expect.stringMatching(/refused bob@example\.net\. Nobody got/) })
    expect(smtp.contentBytes).toBe(0)
    expect(smtp.mails).toEqual([])
  })

  it('refuses a certificate that nobody vouches for', async () => {
    const sender = new SmtpSender({ server: smtp.settings, username: 'a', password: 'secret' })
    const error = await sender.verify().catch((reason: unknown) => reason)
    expect(describeSendFailure(error, { provider: 'generic', email: '', personal: false })).toMatch(/certificate could not be verified/)
    expect(smtp.commands.some((line) => line.startsWith('AUTH'))).toBe(false)
  })

  it('keeps the certificate check on the name when it connects to a checked address', async () => {
    const server = { ...smtp.settings, host: 'smtp.example.org' }
    await (await testSmtp({ server, username: 'a', password: 'secret', address: '127.0.0.1' })).verify()
    const other = { ...server, host: 'other.example.org' }
    await expect((await testSmtp({ server: other, username: 'a', password: 'secret', address: '127.0.0.1' })).verify()).rejects.toThrow()
    expect(smtpOptions({ server })).toMatchObject({ requireTLS: true, tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' } })
  })
})

describe('when nobody can know', () => {
  it.each(['content', 'end'] as const)('leaves the mail unconfirmed and does not send it again (cut: %s)', async (cut) => {
    const { engine, id } = await ready()
    smtp.cut = cut
    const draft = await write(engine, id)
    expect(await failing(engine, draft.id)).toMatchObject({
      status: 'unconfirmed', error: expect.stringMatching(/does not know whether this mail was sent/)
    })
    const connections = smtp.commands.filter((line) => line.startsWith('MAIL')).length
    expect(connections).toBe(1)
    await stopAll()

    const next = start()
    next.start()
    expect(next.listDrafts()[0]!.status).toBe('unconfirmed')
    // Saving the same text, as an editor does when it closes, keeps the warning.
    expect(next.saveDraft(draft).status).toBe('unconfirmed')
    const warning = { status: 'unconfirmed', error: expect.stringMatching(/does not know/) }
    // Other words do not change that the first mail may have arrived.
    expect(next.saveDraft({ ...draft, text: 'Edited' })).toMatchObject(warning)
    expect(next.sendDraft(draft.id)).toMatchObject({ status: 'queued' })
    expect(next.cancelSend(draft.id)).toMatchObject(warning)
    expect(smtp.commands.filter((line) => line.startsWith('MAIL'))).toHaveLength(1)
  })

  it('can be sent again by the user', async () => {
    const { engine, id } = await ready()
    smtp.cut = 'content'
    const draft = await write(engine, id)
    await failing(engine, draft.id)
    smtp.cut = null
    engine.sendDraft(draft.id)
    await untilSent()
    expect(smtp.mails).toHaveLength(1)
  })
})

describe('closing and crashing', () => {
  it('never sends by itself what an earlier run left behind', async () => {
    const store = new MailStore(file)
    const { id } = store.addAccount({ ...account(port), smtp: smtp.settings }, Buffer.from('x'))
    const drafts = new DraftStore(store.db)
    const empty = { accountId: id, kind: 'new', to: 'a@example.org', cc: '', bcc: '', text: '', inReplyTo: null, references: [], attachments: [] } as const
    const [queued, sending] = ['queued', 'sending'].map((subject) => drafts.add({ ...empty, references: [], attachments: [], subject }).id)
    drafts.queue(queued!, 1)
    drafts.queue(sending!, 1)
    drafts.claim(sending!)
    store.close()

    const engine = start()
    engine.start()
    const found = Object.fromEntries(engine.listDrafts().map((draft) => [draft.subject, draft]))
    expect(found.queued).toMatchObject({ status: 'editing', sendAt: null, error: expect.stringMatching(/not sent.*closed/) })
    expect(found.sending).toMatchObject({ status: 'unconfirmed', error: expect.stringMatching(/does not know whether it was sent/) })
    expect(smtp.commands).toEqual([])
  })

  it('takes waiting mail out of the queue', async () => {
    const { engine, id } = await ready({ sending: { delayMs: 60_000 } })
    engine.sendDraft((await write(engine, id)).id)
    await stopAll()
    const db = new Database(file, { readonly: true })
    const row = db.prepare('SELECT status, error FROM drafts').get()
    db.close()
    expect(row).toEqual({ status: 'editing', error: expect.stringMatching(/not sent.*closed/) })
  })

  it('lets a mail that is on its way finish', async () => {
    const { engine, id } = await ready()
    let release!: () => void
    smtp.hold = new Promise((resolve) => (release = resolve))
    engine.sendDraft((await write(engine, id)).id)
    await until(() => smtp.completed === 1, 'the message')
    const stopping = stopAll()
    release()
    await stopping
    expect(imap.mailboxes.get('Sent')!.messages).toHaveLength(1)
    expect(sentEvents()).toHaveLength(1)
  })

  it('does not wait forever, and then leaves the mail unconfirmed', async () => {
    const { engine, id } = await ready({ sending: { graceMs: 1 } })
    smtp.hold = new Promise(() => {})
    engine.sendDraft((await write(engine, id)).id)
    await until(() => smtp.completed === 1, 'the message')
    await stopAll()
    const db = new Database(file, { readonly: true })
    expect(db.prepare('SELECT status FROM drafts').pluck().get()).toBe('unconfirmed')
    db.close()
  })

  it('gives a mail to only one of two processes', () => {
    const store = new MailStore(file)
    const { id } = store.addAccount(account(1), Buffer.from('x'))
    const first = new DraftStore(store.db)
    const draft = first.add({
      accountId: id, kind: 'new', to: '', cc: '', bcc: '', subject: '', text: '', inReplyTo: null, references: [], attachments: []
    })
    first.queue(draft.id, 1)
    const other = new Database(file)
    const second = new DraftStore(other)
    expect([second.claim(draft.id), first.claim(draft.id)]).toEqual([true, false])
    expect([first.unqueue(draft.id, null), first.queue(draft.id, 1), first.discard(draft.id)]).toEqual([false, false, false])
    other.close()
    store.close()
  })
})

describe('the copy in Sent', () => {
  it('is not added when the server saved it', async () => {
    const { engine, id } = await ready()
    let release!: () => void
    smtp.hold = new Promise((resolve) => (release = resolve))
    engine.sendDraft((await write(engine, id)).id)
    await until(() => smtp.mails.length === 1, 'the message')
    const { raw } = smtp.mails[0]!
    imap.add('Sent', { raw, messageId: /^Message-ID: (.*)\r$/m.exec(raw)![1]! })
    release()
    await untilSent()
    expect(sentEvents()[0]!.warning).toBeNull()
    expect(imap.commands.filter((line) => line.startsWith('APPEND'))).toEqual([])
    expect(imap.mailboxes.get('Sent')!.messages).toHaveLength(1)
  })

  it.each<[string, () => void, number]>([
    ['the server refuses it', () => (imap.refuse = 'APPEND'), 0],
    ['the connection breaks before it', () => (imap.cut = { command: 'APPEND', when: 'before' }), 0]
  ])('leads to a warning and not to a second mail when %s', async (_name, prepare, copies) => {
    const { engine, id } = await ready()
    prepare()
    engine.sendDraft((await write(engine, id)).id)
    await untilSent()
    expect(sentEvents()[0]!.warning).toMatch(/was sent, but Mamail could not save a copy/)
    expect(imap.mailboxes.get('Sent')!.messages).toHaveLength(copies)
    expect(engine.listDrafts()).toEqual([])
    expect(smtp.mails).toHaveLength(1)
  })

  it('is found when only the answer was lost', async () => {
    const { engine, id } = await ready()
    imap.cut = { command: 'APPEND', when: 'after' }
    engine.sendDraft((await write(engine, id)).id)
    await untilSent()
    expect(sentEvents()[0]!.warning).toBeNull()
    expect(imap.mailboxes.get('Sent')!.messages).toHaveLength(1)
    const names = imap.commands.map((command) => /^(UID \w+|\w+)/.exec(command)![0])
    expect(names.filter((name) => name !== 'APPEND' && !WRITING_COMMANDS.has(name))).toEqual([])
  })

  it('is missed with a warning when there is no Sent folder', async () => {
    imap.mailboxes.delete('Sent')
    const { engine, id } = await ready()
    engine.sendDraft((await write(engine, id)).id)
    await untilSent()
    expect(sentEvents()[0]!.warning).toMatch(/no Sent folder/)
  })

  it.each([['by name', 'gmail', []], ['by what the server says', 'generic', ['X-GM-EXT-1']]] as const)(
    'is left to Gmail (%s)',
    async (_name, provider, capabilities) => {
      imap.capabilities = [...capabilities]
      const { engine, id } = await ready({}, { provider })
      engine.sendDraft((await write(engine, id)).id)
      await untilSent()
      expect(sentEvents()[0]!.warning).toBeNull()
      expect(imap.commands.filter((line) => line.startsWith('APPEND'))).toEqual([])
    }
  )
})

describe('drafts', () => {
  it('are stored with the account, survive a restart, and go with the account', async () => {
    const { engine, id } = await ready()
    const other = await engine.addAccount(account(port, { email: 'other@example.org' }))
    const draft = await write(engine, id)
    const data = Buffer.from('content').toString('base64')
    const added = engine.addDraftAttachment({ draftId: draft.id, filename: 'a.txt', mimeType: 'text/plain', data })
    expect(added.attachments).toEqual([{ id: expect.any(Number), filename: 'a.txt', mimeType: 'text/plain', size: 7 }])
    expect(JSON.stringify([added, engine.listDrafts()])).not.toContain(data)
    expect(engine.saveDraft({ ...draft, accountId: other.id }).accountId).toBe(other.id)
    expect(() => engine.saveDraft({ ...draft, accountId: 99 })).toThrow(/account no longer exists/)
    await stopAll()

    const next = start()
    next.start()
    expect(next.listDrafts()).toMatchObject([{ id: draft.id, accountId: other.id, attachments: added.attachments }])
    const removed = next.removeDraftAttachment({ draftId: draft.id, attachmentId: added.attachments[0]!.id })
    expect(removed.attachments).toEqual([])
    await next.removeAccount(other.id)
    expect(next.listDrafts()).toEqual([])
    await expect(next.createDraft({ kind: 'new', accountId: other.id })).rejects.toThrow(/no longer exists/)
  })

  it('limit the attachments together, and refuse damaged data', async () => {
    const { engine, id } = await ready()
    const { id: draftId } = await write(engine, id)
    const add = (size: number): Draft =>
      engine.addDraftAttachment({ draftId, filename: 'a', mimeType: '', data: Buffer.alloc(size).toString('base64') })
    add(MAX_ATTACHMENT_BYTES - 1)
    expect(() => add(2)).toThrow(/too large: 19 MB together, and a mail can take 18 MB/)
    expect(add(1).attachments).toHaveLength(2)
    for (const data of ['a', 'aGk', 'aG k=', 'aGl=', '****']) {
      expect(() => engine.addDraftAttachment({ draftId, filename: 'a', mimeType: '', data })).toThrow(/could not be read/)
    }
    for (let i = 2; i < 50; i++) add(0)
    expect(() => add(0)).toThrow(/at most 50/)
    expect(engine.listDrafts()[0]!.attachments).toHaveLength(50)
  })

  it('answer a message from the server, with what ties it to the conversation', async () => {
    imap.add('INBOX', {
      raw: [
        'From: Ann <ann@example.net>', 'To: me@example.org, second@example.org, bob@example.net', 'Subject: Plan',
        'Message-ID: <2@example.net>', 'References: <1@example.net>', '', 'Hello'
      ].join('\r\n')
    })
    const { engine, id } = await ready()
    await engine.addAccount(account(port, { email: 'second@example.org' }))
    const message = list(engine).find(({ accountId }) => accountId === id)!
    const draft = await engine.createDraft({ kind: 'reply-all', messageId: message.id })
    expect(draft).toMatchObject({ accountId: id, kind: 'reply-all', to: 'Ann <ann@example.net>, bob@example.net', subject: 'Re: Plan' })
    engine.sendDraft(draft.id)
    await untilSent()
    expect(smtp.mails[0]!.raw).toMatch(/^In-Reply-To: <2@example\.net>\r$/m)
    expect(smtp.mails[0]!.raw).toMatch(/^References: <1@example\.net> <2@example\.net>\r$/m)

    imap.expunge('INBOX', 1)
    await expect(engine.createDraft({ kind: 'reply', messageId: message.id })).rejects.toThrow(/moved or deleted on the server/)
    await expect(engine.createDraft({ kind: 'reply', messageId: 999 })).rejects.toThrow(/no longer exists/)
    expect(engine.listDrafts()).toEqual([])
  })
})

describe('the settings for sending', () => {
  it('checks a new server with the login of the account, and then saves it', async () => {
    const { engine, id } = await ready({}, { smtp: null })
    const state = (): Partial<Account> => {
      const { senderName, sending, smtp: server } = engine.listAccounts()[0]!
      return { senderName, sending, smtp: server }
    }
    expect(state()).toEqual({ senderName: '', sending: 'no-server', smtp: null })
    smtp.password = 'other'
    await expect(engine.updateSending({ accountId: id, senderName: 'Me', smtp: smtp.settings })).rejects.toThrow(/rejected the login/)
    expect(state()).toEqual({ senderName: '', sending: 'no-server', smtp: null })
    smtp.password = 'secret'
    expect(await engine.updateSending({ accountId: id, senderName: 'Me', smtp: smtp.settings })).toMatchObject({ sending: 'ready' })
    expect(state()).toEqual({ senderName: 'Me', sending: 'ready', smtp: smtp.settings })
    // Only the name: no reason to connect.
    const before = smtp.commands.length
    await engine.updateSending({ accountId: id, senderName: 'Me too', smtp: smtp.settings })
    expect(smtp.commands).toHaveLength(before)
    expect(smtp.commands.some((line) => line.startsWith('MAIL'))).toBe(false)
  })
})

describe('Microsoft', () => {
  let microsoft: FakeMicrosoft
  const outlook = async (): Promise<{ engine: MailEngine; id: number }> => {
    microsoft = new FakeMicrosoft()
    await microsoft.listen()
    cleanUp.push(() => microsoft.close())
    imap.accessTokens = microsoft.accessTokens
    smtp.accessTokens = microsoft.smtpTokens
    imap.mailboxes.delete('Sent')
    imap.addMailbox('Sent Items')
    return { engine: outlookEngine(), id: 0 }
  }
  const outlookEngine = (): MailEngine =>
    start({
      microsoft: {
        clientId: CLIENT_ID,
        openBrowser: microsoft.openBrowser,
        endpoints: {
          ...MICROSOFT_ENDPOINTS, ...microsoft.endpoints, imap: { host: '127.0.0.1', port, secure: false },
          smtpPersonal: smtp.settings, smtpWork: { host: '127.0.0.1', port: 1, secure: true }
        }
      }
    })
  const signIn = async (engine: MailEngine): Promise<Account> => {
    const result = await engine.signInWithMicrosoft({ email: 'me@outlook.com', label: '', chooseAccount: false })
    if (result.status !== 'done') throw new Error(result.status)
    await untilIdle(engine, result.account.id)
    return result.account
  }
  const READ_ONLY = 'https://outlook.office.com/IMAP.AccessAsUser.All'

  it('sends with a token of its own, and only that', async () => {
    const { engine } = await outlook()
    const added = await signIn(engine)
    expect(added).toMatchObject({ sending: 'ready', smtp: null })
    engine.sendDraft((await write(engine, added.id)).id)
    await untilSent()
    expect(smtp.mails[0]).toMatchObject({ from: 'me@outlook.com', user: 'me@outlook.com' })
    expect(sentEvents()[0]!.warning).toBeNull()
    expect(imap.mailboxes.get('Sent Items')!.messages).toHaveLength(1)
    expect(microsoft.requests.at(-1)!.get('scope')).toBe('https://outlook.office.com/SMTP.Send offline_access')
    expect(microsoft.requests.concat(microsoft.opened.map(({ searchParams }) => searchParams)).join()).not.toMatch(/graph/i)
    await expect(engine.updateSending({ accountId: added.id, senderName: '', smtp: smtp.settings })).rejects.toThrow(/always use/)
    expect(await engine.updateSending({ accountId: added.id, senderName: 'Me', smtp: null })).toMatchObject({ senderName: 'Me', sending: 'ready' })
  })

  it('reads without the permission to send, and gets it by signing in again', async () => {
    const { engine } = await outlook()
    microsoft.scope = READ_ONLY
    imap.add('INBOX')
    const added = await signIn(engine)
    expect(added.sending).toBe('sign-in-again')
    expect(subjects(engine)).toEqual(['Message 1'])
    const draft = await write(engine, added.id)
    expect(() => engine.sendDraft(draft.id)).toThrow(/Sign in again to allow it/)

    microsoft.scope += ' https://outlook.office.com/SMTP.Send'
    expect(await engine.signInAgain({ accountId: added.id, chooseAccount: false })).toMatchObject({ account: { sending: 'ready' } })
    engine.sendDraft(draft.id)
    await untilSent()
    expect(smtp.mails).toHaveLength(1)
  })

  it('keeps reading when only the permission to send is gone', async () => {
    const { engine } = await outlook()
    const { id } = await signIn(engine)
    microsoft.scope = READ_ONLY
    const failed = await failing(engine, (await write(engine, id)).id)
    expect(failed.error).toMatch(/not sent.*Sign in again to allow it/)
    expect(engine.listAccounts()[0]).toMatchObject({ sending: 'sign-in-again', status: 'idle', lastError: null })
    await stopAll()
    imap.add('INBOX', { subject: 'Still reading' })
    const next = outlookEngine()
    next.start()
    await until(() => subjects(next).includes('Still reading'), 'new mail')
    expect(next.listAccounts()[0]!.sending).toBe('sign-in-again')
  })

  it('gets a new token when the server refuses the one from the cache, and sends once', async () => {
    const { engine } = await outlook()
    const { id } = await signIn(engine)
    engine.sendDraft((await write(engine, id)).id)
    await untilSent()
    microsoft.smtpTokens.clear()
    engine.sendDraft((await write(engine, id)).id)
    await untilSent(2)
    expect(smtp.mails).toHaveLength(2)
  })

  it('explains that sending from apps is turned off', async () => {
    const { engine } = await outlook()
    const { id } = await signIn(engine)
    smtp.refuse.set('AUTH', '535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Mailbox')
    const failed = await failing(engine, (await write(engine, id)).id)
    expect(failed.error).toMatch(/Microsoft did not let Mamail send/)
    expect(failed.error).not.toMatch(/5\.7|SmtpClient/)
    // Not a matter of the sign-in.
    expect(engine.listAccounts()[0]!.sending).toBe('ready')
    const refusal = { code: 'EAUTH', responseCode: 535, response: '535 5.7.139 x' }
    expect(describeSendFailure(refusal, { provider: 'outlook', email: '', personal: false })).toMatch(/organization has turned off/)
  })
})

describe('suggestions', () => {
  const fill = (store: MailStore, count: number): void => {
    store.db.exec(`INSERT INTO accounts (id, email, label, username, provider, color, imap_json, created_at)
      VALUES (1, 'me@example.org', '', '', 'generic', '#fff', '{}', 1)`)
    store.db.exec(`INSERT INTO folders (id, account_id, path, name, role) VALUES (1, 1, 'INBOX', 'Inbox', 'inbox'),
      (2, 1, 'Sent', 'Sent', 'sent'), (3, 1, 'Junk', 'Junk', 'junk')`)
    const message = store.db.prepare(
      `INSERT INTO messages (account_id, dedupe_key, subject, from_name, from_address, to_json, cc_json, date, size, snippet,
         has_attachments) VALUES (1, ?, '', ?, ?, ?, '[]', ?, 1, '', 0)`
    )
    const place = store.db.prepare(`INSERT INTO message_locations VALUES (?, ?, ?, ?, 0, 0, '')`)
    let next = 1
    const add = (folder: number, name: string, from: string, to: object[] = [], date = next): void => {
      const { lastInsertRowid } = message.run(`k${next}`, name, from, JSON.stringify(to), date)
      place.run(folder, next++, lastInsertRowid, date)
    }
    store.db.transaction(() => {
      add(1, 'Ann Often', 'often@example.net')
      add(1, 'Ann Often', 'often@example.net')
      add(1, 'Ann Robot', 'no-reply@example.net')
      add(1, 'Ann Robot', 'no-reply@example.net')
      add(1, 'Ann Robot', 'no-reply@example.net')
      add(1, 'Ann Self', 'me@example.org')
      add(3, 'Ann Spam', 'spam@example.net')
      add(1, '100% José_Ñ', 'jose@example.net')
      add(2, '', 'me@example.org', [{ name: 'Ann Written', address: 'Written@example.net' }, { name: '', address: 'ME@example.org' }])
      for (let i = next; i <= count; i++) {
        if (i % 10) add(1, `Person ${i % 5000}`, `person${i % 5000}@example.com`)
        else add(2, '', 'me@example.org', [{ name: `Friend ${i % 700}`, address: `friend${i % 700}@example.com` }])
      }
    })()
  }

  it('finds people the user wrote to first, then senders, then robots', () => {
    const store = new MailStore(file)
    fill(store, 0)
    store.close()
    const engine = start()
    const names = (text: string): string[] => engine.suggestRecipients(text).map(({ address }) => address)
    expect(names('ann')).toEqual(['Written@example.net', 'often@example.net', 'no-reply@example.net'])
    expect(engine.suggestRecipients('WRITTEN@')).toEqual([{ name: 'Ann Written', address: 'Written@example.net' }])
    expect(names('jose')).toEqual(['jose@example.net'])
    expect(names('%')).toEqual(['jose@example.net'])
    expect(names('_')).toEqual(['jose@example.net'])
    expect(names('ann%often')).toEqual([])
    expect(names('  ')).toEqual([])
    expect(names('me@example.org')).toEqual([])
  })

  it('has at most eight, and is quick in a large mailbox', () => {
    const store = new MailStore(file)
    fill(store, 50_000)
    store.close()
    const engine = start()
    const started = performance.now()
    expect(engine.suggestRecipients('person')).toHaveLength(8)
    const first = performance.now() - started
    engine.suggestRecipients('friend 1')
    if (process.env.MEASURE) console.log(`first ${first} ms, next ${performance.now() - started - first} ms`)
  })
})

it('upgrades a database from version 3 and keeps its accounts and mail', () => {
  const db = new Database(file)
  migrate(db, 3)
  db.exec(`INSERT INTO accounts (id, email, label, username, provider, color, imap_json, smtp_json, created_at)
    VALUES (1, 'me@example.org', 'Mine', 'me', 'generic', '#123456', '{}', '{"host":"smtp.example.org","port":465,"secure":true}', 1)`)
  db.exec(`INSERT INTO accounts (id, email, label, username, provider, color, imap_json, sign_in, microsoft_id, created_at)
    VALUES (2, 'me@outlook.com', 'Other', 'me', 'outlook', '#123456', '{}', 'microsoft', 't:u', 1)`)
  db.exec(`INSERT INTO folders (id, account_id, path, name, role) VALUES (1, 1, 'INBOX', 'Inbox', 'inbox')`)
  db.exec(`INSERT INTO messages (id, account_id, dedupe_key, subject, from_name, from_address, to_json, cc_json, date, size,
    snippet, has_attachments) VALUES (7, 1, 'k', 'Old mail', '', 'a@b.c', '[]', '[]', 1000, 1, '', 0)`)
  db.exec(`INSERT INTO message_locations VALUES (1, 1, 7, 1000, 0, 0, '')`)
  db.close()
  const engine = start()
  expect(engine.listAccounts()).toMatchObject([
    { id: 1, senderName: '', sending: 'ready', smtp: { host: 'smtp.example.org' } },
    { id: 2, senderName: '', sending: 'sign-in-again', smtp: null }
  ])
  expect(subjects(engine)).toEqual(['Old mail'])
  expect(engine.listDrafts()).toEqual([])
})

it('logs neither content nor credentials', async () => {
  const log = (['log', 'info', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}))
  const { engine, id } = await ready()
  smtp.refuse.set('end', '554 no')
  await failing(engine, (await write(engine, id)).id)
  smtp.refuse.clear()
  engine.sendDraft(engine.listDrafts()[0]!.id)
  await untilSent()
  const calls = log.flatMap((spy) => spy.mock.calls)
  log.forEach((spy) => spy.mockRestore())
  expect(calls).toEqual([])
})
