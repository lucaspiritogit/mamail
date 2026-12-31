import type { ImapFlow } from 'imapflow'
import type { FolderRole } from '@shared/types'
import type { ReadOnlyImapClient } from '../sync/client'
import { uidSet } from '../sync/fetch'

export type WritableFlag = '\\Seen' | '\\Flagged'

export interface MoveReceipt {
  uidValidity: string
  /** Old UID to new UID, from COPYUID. */
  uids: Map<number, number>
}

/**
 * The only way Mamail changes mail on a server. It is a small object of its own and not the imapflow
 * client, so that EXPUNGE, delete, copy or CLOSE (which expunges too) are out of reach at run time as
 * well. Adding a message works in the Sent folder only. Only src/core/actions may use it.
 */
export interface WritingImapClient {
  readonly usable: boolean
  readonly canMove: boolean
  readonly isGmail: boolean
  /** The same connection for looking things up. */
  readonly reader: ReadOnlyImapClient
  connect(): Promise<void>
  close(): void
  /** Resolves with the UIDVALIDITY. Refuses a mailbox that the server opens read-only. */
  openForWriting(path: string): Promise<string>
  openForReading(path: string): Promise<string>
  /** These three throw unless the server confirmed the whole command. */
  addFlag(uids: number[], flag: WritableFlag): Promise<void>
  removeFlag(uids: number[], flag: WritableFlag): Promise<void>
  /** Resolves with null when the server does not say where the messages went. */
  move(uids: number[], path: string): Promise<MoveReceipt | null>
  /** Keeps the copy of a mail that was just sent, marked as read. Refuses every folder but Sent. */
  appendSentCopy(folder: { path: string; role: FolderRole }, message: Buffer): Promise<void>
}

/** A slow connection still uploads this many bytes per millisecond. */
const UPLOAD_RATE = 50

type Writable = Pick<ImapFlow, 'messageFlagsAdd' | 'messageFlagsRemove' | 'messageMove' | 'append'> & {
  mailboxOpen(path: string, options: { readOnly: boolean }): ReturnType<ImapFlow['mailboxOpen']>
}

export class ReadOnlyFolderError extends Error {}
export class MoveUnsupportedError extends Error {}

const refused = (): Error => Object.assign(new Error('Command refused'), { responseStatus: 'NO' })
const lost = (): Error => Object.assign(new Error('Connection lost'), { code: 'NoConnection' })

export function toWritingClient(client: ReadOnlyImapClient, timeoutMs: number): WritingImapClient {
  // The one place where the read-only type is widened.
  const writable = client as unknown as Writable

  /** Somebody is waiting for this, so a silent server is given up on early. */
  const limited = async <T>(command: Promise<T>, extraMs = 0): Promise<T> => {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        client.close()
        reject(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' }))
      }, timeoutMs + extraMs)
    })
    try {
      return await Promise.race([command, timeout])
    } finally {
      clearTimeout(timer)
    }
  }
  /** imapflow answers false both for a refusal and for a connection that broke halfway. */
  const confirmed = <T>(result: T | false | undefined): T => {
    if (result) return result
    throw client.usable ? refused() : lost()
  }
  const range = (uids: number[]): string => {
    if (uids.length === 0) throw new Error('No messages')
    return uidSet(uids)
  }

  return {
    get usable() {
      return client.usable
    },
    get canMove() {
      return client.capabilities.has('MOVE')
    },
    get isGmail() {
      return client.capabilities.has('X-GM-EXT-1')
    },
    reader: client,
    connect: () => limited(client.connect()),
    close: () => client.close(),
    async openForWriting(path) {
      const box = await limited(writable.mailboxOpen(path, { readOnly: false }))
      if (box.readOnly) throw new ReadOnlyFolderError()
      return String(box.uidValidity ?? 0)
    },
    async openForReading(path) {
      const box = await limited(client.mailboxOpen(path, { readOnly: true }))
      return String(box.uidValidity ?? 0)
    },
    async addFlag(uids, flag) {
      confirmed(await limited(writable.messageFlagsAdd(range(uids), [flag], { uid: true })))
    },
    async removeFlag(uids, flag) {
      confirmed(await limited(writable.messageFlagsRemove(range(uids), [flag], { uid: true })))
    },
    async move(uids, path) {
      // Without MOVE imapflow would copy, mark as deleted and expunge. Without UIDPLUS that last step
      // also destroys every other message that was marked as deleted, so it must never get that far.
      if (!client.capabilities.has('MOVE')) throw new MoveUnsupportedError()
      const { uidMap, uidValidity } = confirmed(await limited(writable.messageMove(range(uids), path, { uid: true })))
      return uidMap && uidValidity ? { uidValidity: String(uidValidity), uids: uidMap } : null
    },
    async appendSentCopy({ path, role }, message) {
      if (role !== 'sent') throw new Error('Not the Sent folder')
      confirmed(await limited(writable.append(path, message, ['\\Seen']), message.length / UPLOAD_RATE))
    }
  }
}
