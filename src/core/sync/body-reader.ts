import type { MessageLocation } from '../db/store'
import type { ReadOnlyImapClient } from './client'
import { describeFailure, isRefusal } from './errors'

const MAX_SOURCE_BYTES = 40 * 1024 * 1024

/**
 * Downloads message sources on a connection of its own, so that opening a mail never waits for a
 * long sync. The connection is opened on demand and closed when it has not been used for a while.
 */
export class BodyReader {
  private client: ReadOnlyImapClient | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private idleTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(
    private readonly createClient: () => Promise<ReadOnlyImapClient>,
    private readonly idleMs = 60_000
  ) {}

  /** Tries each place the message is stored in. Resolves with null when the server no longer has it. */
  read(locations: MessageLocation[]): Promise<Buffer | null> {
    const result = this.queue.then(() => this.readWithRetry(locations))
    this.queue = result.catch(() => undefined)
    return result
  }

  close(): void {
    this.closed = true
    this.drop()
  }

  private drop(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    this.client?.close()
    this.client = null
  }

  private async readWithRetry(locations: MessageLocation[]): Promise<Buffer | null> {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    const reused = this.client !== null
    try {
      return await this.readOnce(locations)
    } catch (error) {
      this.drop()
      // The server may have dropped the idle connection without us noticing.
      if (!(reused || describeFailure(error).retryNow) || this.closed) throw error
      return await this.readOnce(locations)
    } finally {
      if (this.client) this.idleTimer = setTimeout(() => this.drop(), this.idleMs)
    }
  }

  private async readOnce(locations: MessageLocation[]): Promise<Buffer | null> {
    const client = await this.connected()
    for (const { path, uid, uidValidity } of locations) {
      try {
        const box = await client.mailboxOpen(path, { readOnly: true })
        // After a UIDVALIDITY change this UID may belong to a different message.
        if (String(box.uidValidity ?? 0) !== uidValidity) continue
        const row = await client.fetchOne(uid, { source: { maxLength: MAX_SOURCE_BYTES } }, { uid: true })
        if (row && row.source?.length) return row.source
      } catch (error) {
        if (!isRefusal(error) || !client.usable) throw error
      }
    }
    return null
  }

  private async connected(): Promise<ReadOnlyImapClient> {
    if (this.client?.usable) return this.client
    this.drop()
    const client = await this.createClient()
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
}
