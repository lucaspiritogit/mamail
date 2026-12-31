import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ImapFlow } from 'imapflow'
import type { AddAccountInput, MailEvent, MessageSummary, MessageView } from '@shared/types'
import type { SecretBox } from '../../src/main/credentials'
import { MailEngine, type EngineOptions } from '../../src/main/engine'
import { guardErrors, imapOptions, type ImapClientFactory } from '../../src/main/sync/client'

/** The only way to a plaintext connection. It exists in the tests, not in the app. */
export const plaintextClient: ImapClientFactory = (login) =>
  guardErrors(new ImapFlow({ ...imapOptions(login), doSTARTTLS: false }))

export const fakeSecretBox = (available = true): SecretBox => ({
  isAvailable: async () => available,
  encrypt: async (plain) => Buffer.from(plain).map((byte) => byte ^ 0x5a) as Buffer,
  decrypt: async (data) => ({ value: Buffer.from(data.map((byte) => byte ^ 0x5a)).toString(), shouldReEncrypt: false })
})

export function tempDir(): { path: string; remove: () => void } {
  const path = mkdtempSync(join(tmpdir(), 'mamail-test-'))
  return { path, remove: () => rmSync(path, { recursive: true, force: true, maxRetries: 5 }) }
}

export function createEngine(databaseFile: string, options: Partial<EngineOptions> = {}): {
  engine: MailEngine
  events: MailEvent[]
} {
  const events: MailEvent[] = []
  const engine = new MailEngine({
    databaseFile,
    secretBox: fakeSecretBox(),
    onEvent: (event) => events.push(event),
    createClient: plaintextClient,
    eventWindowMs: 5,
    ...options,
    config: { backfillPauseMs: 1, retryBaseMs: 60_000, ...options.config }
  })
  return { engine, events }
}

export const account = (port: number, overrides: Partial<AddAccountInput> = {}): AddAccountInput => ({
  email: 'me@example.org',
  label: 'Me',
  username: 'me@example.org',
  password: 'secret',
  provider: 'generic',
  imap: { host: '127.0.0.1', port, secure: false },
  smtp: null,
  ...overrides
})

export async function until(condition: () => boolean, what = 'condition'): Promise<void> {
  const deadline = Date.now() + 8000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

export const statusOf = (engine: MailEngine, id: number): string =>
  engine.listAccounts().find((entry) => entry.id === id)!.status

export const untilIdle = (engine: MailEngine, id: number): Promise<void> =>
  until(() => {
    const found = engine.listAccounts().find((entry) => entry.id === id)!
    return found.status === 'idle' && found.lastSyncAt !== null
  }, 'the first sync')

/** Runs one more pass and waits for its end. */
export async function resync(engine: MailEngine, id: number): Promise<void> {
  const before = engine.listAccounts().find((entry) => entry.id === id)!.lastSyncAt ?? 0
  await until(() => Date.now() > before)
  engine.syncNow(id)
  await until(() => engine.listAccounts().find((entry) => entry.id === id)!.lastSyncAt! > before, 'a sync pass')
}

export function list(engine: MailEngine, view: MessageView = { kind: 'unified', filter: 'all' }): MessageSummary[] {
  return engine.listMessages({ view, limit: 500 }).messages
}

export const subjects = (engine: MailEngine, view?: MessageView): string[] =>
  list(engine, view).map((message) => message.subject)
