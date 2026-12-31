import type { ExpungeEvent, MailboxObject } from 'imapflow'
import type { AccountStatus, ProviderId } from '@shared/types'
import type { FlagUpdate, FolderState, MailStore } from '../db/store'
import type { ReadOnlyImapClient } from './client'
import { describeFailure, isRefusal } from './errors'
import { fetchMessages, searchUids, uidSet } from './fetch'
import type { Lock } from './lock'
import { mapFolders } from './roles'

export interface SyncConfig {
  pollIntervalMs: number
  /** Messages per folder in the first sync; the rest follows in the background. */
  firstSyncSize: number
  batchSize: number
  backfillPauseMs: number
  /** Without CONDSTORE, flags of this many recent messages are compared. */
  flagWindow: number
  /** Without CONDSTORE, folders other than the inbox are compared every n-th pass only. */
  otherFoldersEvery: number
  fullPassMs: number
  retryBaseMs: number
  retryMaxMs: number
  authRetryMs: number
}

export const DEFAULT_SYNC_CONFIG: SyncConfig = {
  pollIntervalMs: 2 * 60_000,
  firstSyncSize: 500,
  batchSize: 100,
  backfillPauseMs: 250,
  flagWindow: 500,
  otherFoldersEvery: 5,
  fullPassMs: 30 * 60_000,
  retryBaseMs: 15_000,
  retryMaxMs: 15 * 60_000,
  // Repeated failed logins can lock an account, so wait long unless the user asks.
  authRetryMs: 30 * 60_000
}

export interface AccountSyncDeps {
  accountId: number
  provider: ProviderId
  store: MailStore
  config: SyncConfig
  createClient: () => Promise<ReadOnlyImapClient>
  /** Shared with the actions of this account. */
  lock: Lock
  onStatus: (status: AccountStatus, error: string | null, syncedAt?: number) => void
  onFolders: () => void
  onMessages: () => void
}

class Stopped extends Error {}

type FolderPlace = Pick<FolderState, 'id' | 'path' | 'uidValidity'>

/** A connection that worked for this long was good. Losing it is not a failure to connect. */
const PROVEN_AFTER = 5 * 60_000

/** Keeps one account up to date. Accounts are independent, so one that fails cannot hold up the others. */
export class AccountSync {
  private client: ReadOnlyImapClient | null = null
  private stopped = false
  private requested = false
  private wake: (() => void) | null = null
  private running: Promise<void> | null = null
  private passes = 0
  /** False while using a connection that was left open by an earlier pass. */
  private freshConnection = true
  private connectedAt = Infinity
  private lastFullPass = 0
  private deletedSomething = false
  /** An action left messages without a folder, which only a complete pass can find again. */
  private strays = false
  private release: (() => void) | null = null
  /** UIDs still to download per folder, so that a huge mailbox is not searched again for every batch. */
  private readonly backlog = new Map<number, number[]>()

  constructor(private readonly deps: AccountSyncDeps) {}

  start(): void {
    this.running ??= this.loop()
  }

  /** Syncs as soon as possible, also when waiting to retry after an error. */
  syncNow(): void {
    this.requested = true
    this.wake?.()
  }

  /** After an action whose result is not fully known: nothing is cleaned up before every folder was read again. */
  findStrays(): void {
    this.strays = true
    this.syncNow()
  }

  /** Runs with nobody else working on this account. */
  private async exclusively<T>(work: () => Promise<T>): Promise<T> {
    this.release = await this.deps.lock.acquire()
    try {
      this.checkStopped()
      return await work()
    } finally {
      this.release?.()
      this.release = null
    }
  }

  /** Lets a waiting action go first in the middle of a long download. */
  private async giveWay(client: ReadOnlyImapClient, folder: FolderPlace): Promise<void> {
    if (!this.deps.lock.contended || !this.release) return
    this.release()
    this.release = null
    this.release = await this.deps.lock.acquire()
    this.checkStopped()
    // Opened again, because a server may keep showing the state from before the action.
    const box = await this.open(client, folder)
    if (String(box.uidValidity ?? 0) !== folder.uidValidity) {
      throw Object.assign(new Error('The folder was replaced'), { responseStatus: 'NO' })
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.wake?.()
    this.dropClient()
    await this.running
  }

  private async loop(): Promise<void> {
    const { config, onStatus, provider } = this.deps
    let failures = 0
    while (!this.stopped) {
      this.requested = false
      let delay: number
      try {
        onStatus('syncing', null)
        const startedAt = Date.now()
        await this.pass()
        failures = 0
        onStatus('idle', null, Date.now())
        const due = startedAt + config.pollIntervalMs
        await this.backfillUntil(due)
        delay = Math.max(0, due - Date.now())
      } catch (error) {
        this.dropClient()
        if (this.stopped || error instanceof Stopped) return
        const failure = describeFailure(error, provider)
        if (failure.retryNow) continue
        // Servers drop idle connections all the time. Only a new one that fails is worth reporting.
        const proven = !this.freshConnection || Date.now() - this.connectedAt > PROVEN_AFTER
        if (failure.kind === 'network' && proven) continue
        onStatus(failure.kind === 'auth' ? 'auth-error' : 'error', failure.message)
        delay =
          failure.kind === 'auth'
            ? config.authRetryMs
            : Math.min(config.retryMaxMs, config.retryBaseMs * 2 ** Math.min(failures, 16)) * (0.8 + Math.random() * 0.4)
        failures++
      }
      await this.wait(delay)
    }
  }

  private wait(ms: number): Promise<void> {
    if (this.stopped || this.requested) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.wake = null
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.wake = done
    })
  }

  private dropClient(): void {
    this.client?.close()
    this.client = null
    this.backlog.clear()
  }

  private checkStopped(): void {
    if (this.stopped) throw new Stopped()
  }

  private async connected(): Promise<{ client: ReadOnlyImapClient; isNew: boolean }> {
    if (this.client?.usable) return { client: this.client, isNew: false }
    this.freshConnection = true
    this.connectedAt = Infinity
    this.dropClient()
    const client = await this.deps.createClient()
    this.checkStopped()
    this.client = client
    await client.connect()
    this.connectedAt = Date.now()
    this.checkStopped()
    return { client, isNew: true }
  }

  private async pass(): Promise<void> {
    const { store, accountId, config } = this.deps
    const { client, isNew } = await this.connected()
    this.freshConnection = isNew
    const full = Date.now() - this.lastFullPass >= config.fullPassMs
    if (this.strays) {
      this.strays = false
      this.deletedSomething = true
    }
    if (isNew || full) await this.exclusively(() => this.syncFolderList(client))

    for (const folder of store.folderStates(accountId)) {
      this.checkStopped()
      try {
        await this.exclusively(() => this.syncFolder(client, folder.id, full))
      } catch (error) {
        // A single folder may be unreadable (shared or broken). Without the inbox there is no point.
        if (!isRefusal(error) || !client.usable || folder.role === 'inbox') throw error
      }
    }

    await this.exclusively(async () => {
      // Strays from an action during this pass may be in a folder that was read before it.
      if (!this.deletedSomething || this.strays) return
      store.deleteOrphans(accountId)
      this.deletedSomething = false
    })
    if (full) this.lastFullPass = Date.now()
    this.passes++
  }

  private async syncFolderList(client: ReadOnlyImapClient): Promise<void> {
    const { store, accountId } = this.deps
    const folders = mapFolders(await client.list(), this.isGmail(client))
    this.checkStopped()
    // An answer without an inbox is a server hiccup, not a reason to drop local mail.
    if (!folders.some((folder) => folder.role === 'inbox')) {
      if (store.folderStates(accountId).length > 0) return
      throw Object.assign(new Error('No inbox listed'), { responseStatus: 'NO' })
    }
    if (store.replaceFolders(accountId, folders)) {
      this.deletedSomething = true
      this.deps.onFolders()
    }
  }

  private isGmail(client: ReadOnlyImapClient): boolean {
    return client.capabilities.has('X-GM-EXT-1')
  }

  private async open(client: ReadOnlyImapClient, folder: Pick<FolderState, 'path'>): Promise<MailboxObject> {
    const box = await client.mailboxOpen(folder.path, { readOnly: true })
    this.checkStopped()
    return box
  }

  private async syncFolder(client: ReadOnlyImapClient, folderId: number, full: boolean): Promise<void> {
    const { store, config, accountId } = this.deps
    const folder = store.folderStates(accountId).find((entry) => entry.id === folderId)
    if (!folder) return
    const box = await this.open(client, folder)
    const uidValidity = String(box.uidValidity ?? 0)
    const highestModseq =
      client.enabled.has('CONDSTORE') && !box.noModseq && box.highestModseq ? String(box.highestModseq) : null
    const exists = box.exists ?? 0

    if (folder.lastUid === null || folder.uidValidity !== uidValidity) {
      const lastUid = box.uidNext ? box.uidNext - 1 : Math.max(0, ...(exists ? await searchUids(client, 1, '*') : []))
      this.checkStopped()
      store.resetFolder(folder.id, { uidValidity, lastUid, highestModseq, serverExists: exists })
      this.backlog.delete(folder.id)
      if (folder.lastUid !== null) {
        this.deletedSomething = true
        this.changed()
      }
      await this.backfill(client, { ...folder, uidValidity }, config.firstSyncSize)
      return
    }

    // 1. New mail.
    let newest = folder.lastUid
    let arrived: number[] = []
    if (exists > 0 && (!box.uidNext || box.uidNext - 1 > newest)) {
      arrived = await searchUids(client, newest + 1, box.uidNext ? box.uidNext - 1 : '*')
      await this.download(client, folder, arrived)
    }
    newest = box.uidNext ? Math.max(newest, box.uidNext - 1) : Math.max(newest, ...arrived.slice(-1))

    // 2. Changed flags, and with QRESYNC deletions too.
    const oldest = folder.backfillBefore || 1
    const canDiff = highestModseq !== null && folder.highestModseq !== null
    let deletionsKnown = false
    if (canDiff) {
      if (highestModseq !== folder.highestModseq && oldest <= folder.lastUid) {
        await this.applyChangesSince(client, folder, `${oldest}:${folder.lastUid}`, BigInt(folder.highestModseq!))
      }
      deletionsKnown = client.enabled.has('QRESYNC')
    } else if (exists > 0 && (full || folder.role === 'inbox' || this.passes % config.otherFoldersEvery === 0)) {
      await this.compareFlags(client, folder.id, full ? -1 : config.flagWindow)
    }

    // 3. Deletions: when the numbers do not add up, compare the UIDs themselves.
    const expected = (folder.serverExists ?? 0) + arrived.length
    if (full || (!deletionsKnown && expected !== exists)) {
      await this.compareUids(client, folder, oldest, newest, exists)
    }

    this.checkStopped()
    store.commitFolder(folder.id, { lastUid: newest, highestModseq, serverExists: exists })
  }

  /** Newest first, so that what matters shows up early. */
  private async download(client: ReadOnlyImapClient, folder: FolderPlace, uids: number[]): Promise<void> {
    const newestFirst = [...uids].sort((a, b) => b - a)
    for (let i = 0; i < newestFirst.length; i += this.deps.config.batchSize) {
      if (i > 0) await this.giveWay(client, folder)
      await this.saveBatch(client, folder.id, newestFirst.slice(i, i + this.deps.config.batchSize))
    }
  }

  private async saveBatch(
    client: ReadOnlyImapClient,
    folderId: number,
    uids: number[],
    backfillBefore?: number
  ): Promise<void> {
    const { store, accountId } = this.deps
    const messages = await fetchMessages(client, uids, this.isGmail(client), (keys) => store.knownKeys(accountId, keys))
    this.checkStopped()
    store.saveMessages(accountId, folderId, messages, backfillBefore)
    if (messages.length > 0) this.changed()
  }

  private async applyChangesSince(
    client: ReadOnlyImapClient,
    folder: FolderState,
    range: string,
    changedSince: bigint
  ): Promise<void> {
    const vanished: number[] = []
    const updates: FlagUpdate[] = []
    const onExpunge = (event: ExpungeEvent): void => {
      if (event.uid) vanished.push(event.uid)
    }
    client.on('expunge', onExpunge)
    try {
      const query = { uid: true, flags: true }
      for await (const row of client.fetch(range, query, { uid: true, changedSince })) {
        if (row.flags) updates.push({ uid: row.uid, flags: [...row.flags] })
      }
    } finally {
      client.off('expunge', onExpunge)
    }
    this.applyFlags(folder.id, updates)
    this.applyDeletions(folder.id, vanished)
  }

  private async compareFlags(client: ReadOnlyImapClient, folderId: number, limit: number): Promise<void> {
    const uids = this.deps.store.localUids(folderId, limit)
    for (let i = 0; i < uids.length; i += 1000) {
      const updates: FlagUpdate[] = []
      const range = uidSet(uids.slice(i, i + 1000))
      for await (const row of client.fetch(range, { uid: true, flags: true }, { uid: true })) {
        if (row.flags) updates.push({ uid: row.uid, flags: [...row.flags] })
      }
      this.applyFlags(folderId, updates)
    }
  }

  private async compareUids(
    client: ReadOnlyImapClient,
    folder: FolderPlace,
    oldest: number,
    newest: number,
    exists: number
  ): Promise<void> {
    // Outside this range are messages that an action has moved here, which are not searched for.
    const local = this.deps.store.localUids(folder.id).filter((uid) => uid >= oldest && uid <= newest)
    const remote = new Set(exists > 0 && oldest <= newest ? await searchUids(client, oldest, newest) : [])
    this.applyDeletions(
      folder.id,
      local.filter((uid) => !remote.has(uid))
    )
    for (const uid of local) remote.delete(uid)
    await this.download(client, folder, [...remote])
  }

  private applyFlags(folderId: number, updates: FlagUpdate[]): void {
    this.checkStopped()
    if (this.deps.store.updateFlags(folderId, updates) > 0) this.changed()
  }

  private applyDeletions(folderId: number, uids: number[]): void {
    this.checkStopped()
    if (this.deps.store.deleteUids(folderId, uids) > 0) {
      this.deletedSomething = true
      this.changed()
    }
  }

  /** Unread counts change along with messages. */
  private changed(): void {
    this.deps.onMessages()
    this.deps.onFolders()
  }

  /**
   * Downloads the next `count` older messages of the open mailbox. The cursor is saved with every
   * batch, so an interrupted first sync continues where it stopped.
   */
  private async backfill(client: ReadOnlyImapClient, place: FolderPlace, count: number): Promise<void> {
    const { store, accountId, config } = this.deps
    const folderId = place.id
    const before = store.folderStates(accountId).find((folder) => folder.id === folderId)?.backfillBefore
    if (!before) return
    let left = this.backlog.get(folderId)
    if (!left) {
      left = before > 1 ? (await searchUids(client, 1, before - 1)).sort((a, b) => b - a) : []
      this.checkStopped()
      this.backlog.set(folderId, left)
    }
    let remaining = count
    while (left.length > 0 && remaining > 0) {
      if (remaining < count) await this.giveWay(client, place)
      const batch = left.slice(0, Math.min(config.batchSize, remaining))
      await this.saveBatch(client, folderId, batch, batch.length === left.length ? 0 : batch[batch.length - 1]!)
      left.splice(0, batch.length)
      remaining -= batch.length
    }
    if (left.length === 0) {
      store.setBackfill(folderId, 0)
      this.backlog.delete(folderId)
    }
  }

  private async backfillUntil(due: number): Promise<void> {
    const { store, accountId, config } = this.deps
    const client = this.client
    const skip = new Set<number>()
    while (client && !this.stopped && !this.requested && Date.now() < due) {
      const folder = store.folderStates(accountId).find((entry) => entry.backfillBefore && !skip.has(entry.id))
      if (!folder) return
      try {
        const same = await this.exclusively(async () => {
          const box = await this.open(client, folder)
          if (String(box.uidValidity ?? 0) !== folder.uidValidity) return false
          await this.backfill(client, folder, config.batchSize)
          return true
        })
        if (!same) return this.syncNow()
      } catch (error) {
        if (!isRefusal(error) || !client.usable) throw error
        skip.add(folder.id)
      }
      await this.wait(config.backfillPauseMs)
    }
  }
}
