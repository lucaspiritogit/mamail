import type { FetchMessageObject } from 'imapflow'
import type { FolderRole, ProviderId } from '@shared/types'
import type { MailStore, MessageIdentity } from '../db/store'
import type { ReadOnlyImapClient } from '../sync/client'
import { describeFailure, isRefusal } from '../sync/errors'
import { dedupeKey, searchUids, uidSet } from '../sync/fetch'
import { LockTimeout, type Lock } from '../sync/lock'
import { MoveUnsupportedError, ReadOnlyFolderError, toWritingClient, type WritableFlag, type WritingImapClient } from './client'

export interface Place {
  id: number
  path: string
  role: FolderRole
  uidValidity: string | null
}

export type Identity = Pick<MessageIdentity, 'id' | 'dedupeKey' | 'messageId'>

export interface Item {
  uid: number
  message: Identity
}

export type FlagOutcome = { kind: 'changed' } | { kind: 'same' } | { kind: 'gone' } | { kind: 'failed'; error: string }

export type MoveOutcome =
  /** uid is null when the message left its folder but was not found in the new one yet. */
  | { kind: 'moved'; uid: number | null; uidValidity: string | null }
  | { kind: 'gone' }
  | { kind: 'failed'; error: string }

export interface ActionTimeouts {
  commandMs: number
  /** How long to wait for a sync that is busy with the same account. */
  lockMs: number
  idleMs: number
  /** Pauses before each look for a sent mail that the server may be saving by itself. */
  sentCopyMs: number[]
  /** The same for Microsoft, where this can take longer. */
  sentCopyMicrosoftMs: number[]
}

export const DEFAULT_ACTION_TIMEOUTS: ActionTimeouts = {
  commandMs: 45_000,
  lockMs: 60_000,
  idleMs: 60_000,
  sentCopyMs: [0, 1500],
  sentCopyMicrosoftMs: [0, 2000, 4000]
}

export interface AccountActionsDeps {
  accountId: number
  provider: ProviderId
  store: MailStore
  lock: Lock
  createClient: () => Promise<ReadOnlyImapClient>
  timeouts: ActionTimeouts
  onChange: () => void
  syncNow: () => void
  /** Some messages are in no known folder until the next complete sync. */
  findStrays: () => void
}

class FolderReplacedError extends Error {}

export const GONE = 'This message was moved or deleted on the server.'
const UNCONFIRMED =
  'The connection was lost, and Mamail could not confirm whether the change was made. It is checking the mailbox again.'
/** How many of the newest messages are looked at when a server cannot say where a message went. */
const RECENT = 200

/** Nothing else in this account can work either after an error like this. */
export const isFatal = (error: unknown): boolean =>
  !isRefusal(error) && !(error instanceof ReadOnlyFolderError) && !(error instanceof FolderReplacedError)

export function explain(error: unknown, provider: ProviderId): string {
  if (error instanceof MoveUnsupportedError) {
    return 'This mail server cannot move messages safely, so Mamail left the message where it is.'
  }
  if (error instanceof ReadOnlyFolderError) return 'The mail server does not allow changes in this folder.'
  if (error instanceof FolderReplacedError) {
    return 'This folder was replaced on the server. Mamail is reading it again. Try again in a moment.'
  }
  if (error instanceof LockTimeout) return 'This account is still syncing. Try again in a moment.'
  const { authenticationFailed } = (error ?? {}) as { authenticationFailed?: boolean }
  if (isRefusal(error) && !authenticationFailed) return 'The mail server refused the change.'
  return describeFailure(error, provider).message
}

/**
 * Changes mail of one account, on a connection of its own that is opened when needed. Every method that
 * talks to the server must run inside `run`, which keeps the sync of this account out of the way.
 */
export class AccountActions {
  private client: WritingImapClient | null = null
  private idleTimer: NodeJS.Timeout | null = null
  private closed = false
  private readonly running = new Set<Promise<unknown>>()

  constructor(private readonly deps: AccountActionsDeps) {}

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.runLocked(work)
    const settled = result.catch(() => undefined).finally(() => this.running.delete(settled))
    this.running.add(settled)
    return result
  }

  /** Resolves when nothing will touch the database any more. */
  async close(): Promise<void> {
    this.closed = true
    this.drop()
    await Promise.all(this.running)
  }

  /** For changes that the server makes on its own as a result of an action. */
  refresh(): void {
    this.deps.syncNow()
  }

  explain(error: unknown): string {
    return explain(error, this.deps.provider)
  }

  async isGmail(): Promise<boolean> {
    return (await this.connected()).isGmail
  }

  async changeFlag(place: Place, uids: number[], flag: WritableFlag, on: boolean): Promise<Map<number, FlagOutcome>> {
    const outcomes = new Map<number, FlagOutcome>()
    let client = await this.openForWriting(place)
    const before = await this.flags(client, uids)
    for (const uid of uids) {
      const flags = before.get(uid)
      if (!flags) outcomes.set(uid, { kind: 'gone' })
      else if (hasFlag(flags, flag) === on) outcomes.set(uid, { kind: 'same' })
    }
    const todo = uids.filter((uid) => !outcomes.has(uid))
    if (todo.length > 0) {
      try {
        await (on ? client.addFlag(todo, flag) : client.removeFlag(todo, flag))
        for (const uid of todo) outcomes.set(uid, { kind: 'changed' })
      } catch (error) {
        // The command may have worked in part, or completely with only the answer missing.
        try {
          client = await this.openForWriting(place)
          const after = await this.flags(client, todo)
          for (const uid of todo) {
            const flags = after.get(uid)
            if (!flags) outcomes.set(uid, { kind: 'gone' })
            else if (hasFlag(flags, flag) === on) outcomes.set(uid, { kind: 'changed' })
            else outcomes.set(uid, { kind: 'failed', error: this.explain(error) })
          }
        } catch {
          for (const uid of todo) outcomes.set(uid, { kind: 'failed', error: UNCONFIRMED })
          this.deps.syncNow()
        }
      }
    }
    if ([...outcomes.values()].some(({ kind }) => kind === 'gone')) this.deps.syncNow()
    return outcomes
  }

  /** Moves messages and repeats locally whatever the server is known to have done. */
  async move(source: Place, target: Place, items: Item[]): Promise<Map<number, MoveOutcome>> {
    const outcomes = new Map<number, MoveOutcome>()
    const client = await this.openForWriting(source)
    if (!client.canMove) throw new MoveUnsupportedError()
    const { isGmail } = client
    const clears = isGmail && (target.role === 'trash' || target.role === 'junk')
    // On Gmail everything but trash and spam is a label, and All Mail has every labelled message.
    const keepSource = isGmail && source.role === 'all' && !clears

    const flags = await this.flags(client, items.map(({ uid }) => uid))
    const todo = items.filter(({ uid }) => flags.has(uid))
    for (const { uid } of items) if (!flags.has(uid)) outcomes.set(uid, { kind: 'gone' })
    if (todo.length < items.length) this.deps.syncNow()
    if (todo.length === 0) return outcomes

    let stray = false
    const moved = ({ uid, message }: Item, newUid: number | null, uidValidity: string | null): void => {
      outcomes.set(uid, { kind: 'moved', uid: newUid, uidValidity })
      const placed = this.deps.store.applyMove({
        messageId: message.id,
        from: { folderId: source.id, uid },
        to: { folderId: target.id, uid: newUid, uidValidity },
        flags: flags.get(uid)!,
        keepSource,
        onlyThere: clears
      })
      if (!placed) stray = true
    }

    let failure: unknown = null
    let unclear = todo
    try {
      const receipt = await client.move(todo.map(({ uid }) => uid), target.path)
      if (receipt) {
        for (const item of todo) {
          const uid = receipt.uids.get(item.uid)
          if (uid !== undefined) moved(item, uid, receipt.uidValidity)
        }
        unclear = todo.filter(({ uid }) => !outcomes.has(uid))
      }
    } catch (error) {
      failure = error
    }

    if (unclear.length > 0) {
      // No COPYUID, a partial move or a lost connection: look at what really happened. This only reads.
      try {
        let left = new Set<number>()
        if (!keepSource) {
          const reader = await this.openForReading(source.path)
          if (reader.uidValidity !== source.uidValidity) throw new FolderReplacedError()
          left = new Set((await this.flags(reader.client, unclear.map(({ uid }) => uid))).keys())
        }
        const gone = unclear.filter(({ uid }) => !left.has(uid))
        const { found, uidValidity } = await this.locate(target, gone.map(({ message }) => message), !isGmail)
        for (const item of unclear) {
          const newUid = found.get(item.message)
          if (left.has(item.uid)) {
            const error = failure ? this.explain(failure) : 'The mail server did not move this message.'
            outcomes.set(item.uid, { kind: 'failed', error })
          } else if (newUid !== undefined) moved(item, newUid, uidValidity)
          else if (!failure) moved(item, null, null)
          else {
            outcomes.set(item.uid, { kind: 'failed', error: keepSource ? this.explain(failure) : UNCONFIRMED })
            stray = true
          }
        }
      } catch {
        for (const item of unclear) {
          if (outcomes.has(item.uid)) continue
          if (failure) outcomes.set(item.uid, { kind: 'failed', error: UNCONFIRMED })
          else moved(item, null, null)
          stray = true
        }
      }
    }
    if (stray) this.deps.findStrays()
    this.deps.onChange()
    return outcomes
  }

  /**
   * Makes sure that a mail that was just sent is in Sent, exactly once: many servers save it by themselves.
   * Runs on its own, not inside `run`, so that others can work during the pauses. Rejects when the copy is missing.
   */
  async keepSentCopy(folder: Pick<Place, 'path' | 'role'>, message: Buffer, messageIds: string[]): Promise<void> {
    const { provider, timeouts } = this.deps
    // Gmail always saves what its server sends. Another copy would show up as a second mail.
    if (provider === 'gmail') return
    const pauses = provider === 'outlook' ? timeouts.sentCopyMicrosoftMs : timeouts.sentCopyMs
    for (const [index, pause] of pauses.entries()) {
      if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause).unref())
      const done = await this.run(async () => {
        if ((await this.isGmail()) || (await this.hasMessage(folder.path, messageIds))) return true
        if (index < pauses.length - 1) return false
        const client = await this.connected()
        try {
          await client.appendSentCopy(folder, message)
        } catch (error) {
          // Perhaps only the answer is missing. Never appended a second time.
          if (isRefusal(error) || !(await this.hasMessage(folder.path, messageIds))) throw error
        }
        return true
      })
      if (done) return
    }
  }

  private async hasMessage(path: string, messageIds: string[]): Promise<boolean> {
    const { client } = await this.openForReading(path)
    for (const id of messageIds) {
      const hits = await client.reader.search({ header: { 'message-id': id } }, { uid: true })
      if (hits === false) throw Object.assign(new Error('Search failed'), { code: 'NoConnection' })
      if (hits && hits.length > 0) return true
    }
    // The search index of some servers is late, so the newest messages are looked at as well.
    const { mailbox } = client.reader
    const next = mailbox ? mailbox.uidNext : 1
    const recent = await searchUids(client.reader, Math.max(1, next - 20), '*')
    return (await this.envelopes(client, recent)).some(({ envelope }) => messageIds.includes(envelope?.messageId ?? ''))
  }

  /** Finds messages in a folder by UID while that is valid, and by what identifies them otherwise. */
  async resolve(
    place: Place,
    items: { uid: number | null; uidValidity: string | null; message: Identity }[]
  ): Promise<{ uids: (number | null)[]; uidValidity: string }> {
    const { client, uidValidity } = await this.openForReading(place.path)
    const known = items.flatMap((item) => (item.uid !== null && item.uidValidity === uidValidity ? [item.uid] : []))
    const present = await this.flags(client, known)
    const taken = new Set(present.keys())
    const uids: (number | null)[] = []
    const recent = this.recentIn(client, place)
    for (const { uid, uidValidity: valid, message } of items) {
      if (uid !== null && valid === uidValidity && present.has(uid)) uids.push(uid)
      else {
        const found = await this.find(client, message, taken, recent)
        if (found !== null) taken.add(found)
        uids.push(found)
      }
    }
    return { uids, uidValidity }
  }

  /** `onlyNew` skips copies that were in the folder before. */
  private async locate(
    place: Place,
    messages: Identity[],
    onlyNew: boolean
  ): Promise<{ found: Map<Identity, number>; uidValidity: string }> {
    const found = new Map<Identity, number>()
    const { client, uidValidity } = await this.openForReading(place.path)
    const taken = new Set<number>()
    if (onlyNew) {
      for (const { id } of messages) {
        for (const copy of this.deps.store.copies(id)) if (copy.folderId === place.id) taken.add(copy.uid)
      }
    }
    const recent = this.recentIn(client, place)
    for (const message of messages) {
      const uid = await this.find(client, message, taken, recent)
      if (uid === null) continue
      taken.add(uid)
      found.set(message, uid)
    }
    return { found, uidValidity }
  }

  /** The newest match in the open folder. A Message-ID alone is not proof, since the sender chooses it. */
  private async find(
    client: WritingImapClient,
    message: Identity,
    taken: Set<number>,
    recent: () => Promise<FetchMessageObject[]>
  ): Promise<number | null> {
    const pick = (rows: FetchMessageObject[]): number | null => {
      const uids = rows
        .filter((row) => !taken.has(row.uid) && dedupeKey(row, client.isGmail) === message.dedupeKey)
        .map((row) => row.uid)
      return uids.length > 0 ? Math.max(...uids) : null
    }
    if (message.messageId) {
      const hits = await client.reader.search({ header: { 'message-id': message.messageId } }, { uid: true })
      const uid = Array.isArray(hits) ? pick(await this.envelopes(client, hits)) : null
      if (uid !== null) return uid
    }
    // Without a Message-ID, or with a search index that has not caught up yet.
    return pick(await recent())
  }

  private recentIn(client: WritingImapClient, place: Place): () => Promise<FetchMessageObject[]> {
    let rows: Promise<FetchMessageObject[]> | undefined
    const load = async (): Promise<FetchMessageObject[]> => {
      const lastUid = this.deps.store.folder(place.id)?.lastUid ?? 0
      return this.envelopes(client, await searchUids(client.reader, Math.max(1, lastUid - RECENT), '*'))
    }
    return () => (rows ??= load())
  }

  private async envelopes(client: WritingImapClient, uids: number[]): Promise<FetchMessageObject[]> {
    const newest = [...uids].sort((a, b) => b - a).slice(0, RECENT)
    if (newest.length === 0) return []
    const rows: FetchMessageObject[] = []
    const query = { uid: true, envelope: true, internalDate: true, size: true }
    for await (const row of client.reader.fetch(uidSet(newest), query, { uid: true })) {
      if (row.envelope) rows.push(row)
    }
    return rows
  }

  /** Flags of those messages that are really in the open folder. */
  private async flags(client: WritingImapClient, uids: number[]): Promise<Map<number, string[]>> {
    const wanted = new Set(uids)
    const found = new Map<number, string[]>()
    if (uids.length === 0) return found
    for await (const row of client.reader.fetch(uidSet(uids), { uid: true, flags: true }, { uid: true })) {
      if (wanted.has(row.uid)) found.set(row.uid, [...(row.flags ?? [])])
    }
    return found
  }

  private async openForWriting(place: Place): Promise<WritingImapClient> {
    const { client, value } = await this.fresh((connection) => connection.openForWriting(place.path))
    if (value !== place.uidValidity) {
      // The same UID may be a different message now.
      this.deps.syncNow()
      throw new FolderReplacedError()
    }
    return client
  }

  private async openForReading(path: string): Promise<{ client: WritingImapClient; uidValidity: string }> {
    const { client, value } = await this.fresh((connection) => connection.openForReading(path))
    return { client, uidValidity: value }
  }

  /** Opening a folder changes nothing, so it is tried again when the server had dropped the idle connection. */
  private async fresh<T>(open: (client: WritingImapClient) => Promise<T>): Promise<{ client: WritingImapClient; value: T }> {
    const client = await this.connected()
    try {
      return { client, value: await open(client) }
    } catch (error) {
      if (client.usable || this.closed) throw error
      const next = await this.connected()
      return { client: next, value: await open(next) }
    }
  }

  private async connected(): Promise<WritingImapClient> {
    if (this.client?.usable) return this.client
    try {
      return await this.connect()
    } catch (error) {
      if (this.closed || !describeFailure(error).retryNow) throw error
      return this.connect()
    }
  }

  private async connect(): Promise<WritingImapClient> {
    this.drop()
    if (this.closed) throw new Error('Closed')
    const client = toWritingClient(await this.deps.createClient(), this.deps.timeouts.commandMs)
    if (this.closed) throw new Error('Closed')
    this.client = client
    try {
      await client.connect()
    } catch (error) {
      this.drop()
      throw error
    }
    return client
  }

  private drop(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    // Only the socket is closed. CLOSE would expunge messages that others marked as deleted.
    this.client?.close()
    this.client = null
  }

  private async runLocked<T>(work: () => Promise<T>): Promise<T> {
    const release = await this.deps.lock.acquire(this.deps.timeouts.lockMs)
    try {
      if (this.closed) throw new Error('Closed')
      if (this.idleTimer) clearTimeout(this.idleTimer)
      this.idleTimer = null
      return await work()
    } finally {
      release()
      if (this.client) this.idleTimer = setTimeout(() => this.drop(), this.deps.timeouts.idleMs)
    }
  }
}

const hasFlag = (flags: string[], flag: WritableFlag): boolean =>
  flags.some((entry) => entry.toLowerCase() === flag.toLowerCase())
