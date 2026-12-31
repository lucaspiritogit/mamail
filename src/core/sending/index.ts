import type { Database } from 'better-sqlite3'
import type {
  AddDraftAttachmentInput,
  Draft,
  MailEvent,
  RemoveDraftAttachmentInput,
  SaveDraftInput
} from '@shared/types'
import { DraftStore, type NewDraft } from '../db/draft-store'
import type { StoredAccount } from '../db/store'
import { isPersonal } from '../oauth/config'
import { SIGN_IN_TO_SEND } from '../oauth/errors'
import { UserError } from '../user-error'
import { oneLine, readRecipients, toAscii, type Recipients } from './addresses'
import { CLOSED, describeSendFailure, INTERRUPTED, NOT_SENT, UNCONFIRMED } from './errors'
import { checkAttachments, safeFilename, safeMimeType } from './files'
import { buildMessage, newMessageId } from './message'
import { UnconfirmedError, type SmtpClient, type SmtpReceipt } from './smtp'

export interface SendingConfig {
  /** How long a mail waits, so that it can still be cancelled. */
  delayMs: number
  /** How long closing Mamail waits for a mail that is on its way. */
  graceMs: number
}

export const DEFAULT_SENDING_CONFIG: SendingConfig = { delayMs: 10_000, graceMs: 2000 }

export interface OutboxDeps {
  database: Database
  config: SendingConfig
  account: (accountId: number) => StoredAccount | null
  /** Runs with a client that is not connected yet. May run a second time, but only after a refused login. */
  withSmtp: <T>(account: StoredAccount, run: (client: SmtpClient) => Promise<T>) => Promise<T>
  /** Resolves with a warning for the user, or null. */
  keepCopy: (account: StoredAccount, message: Buffer, messageIds: string[]) => Promise<string | null>
  emit: (event: MailEvent) => void
}

class ClosedError extends Error {}

const GONE = 'This draft no longer exists.'
const BUSY = 'This mail is being sent, so it cannot be changed now.'
const COPY_UNKNOWN = 'The mail was sent, but Mamail was closed before it could check the copy in the Sent folder.'

export const sendingState = (account: StoredAccount): 'ready' | 'sign-in-again' | 'no-server' => {
  if (account.signIn === 'microsoft') return account.canSend ? 'ready' : 'sign-in-again'
  return account.smtp ? 'ready' : 'no-server'
}

/**
 * Drafts, and the way from a draft to a sent mail. Only the person at the keyboard gets here: nothing that
 * agents can reach may use this.
 */
export class Outbox {
  private readonly drafts: DraftStore
  private readonly timers = new Map<number, NodeJS.Timeout>()
  private readonly running = new Set<Promise<void>>()
  private readonly abort = new AbortController()
  private stopping = false

  constructor(private readonly deps: OutboxDeps) {
    this.drafts = new DraftStore(deps.database)
  }

  /** Nothing from an earlier run is sent by itself. */
  start(): void {
    this.drafts.recover(CLOSED, INTERRUPTED)
  }

  async stop(): Promise<void> {
    this.stopping = true
    for (const [id, timer] of this.timers) {
      clearTimeout(timer)
      this.drafts.unqueue(id, CLOSED)
    }
    this.timers.clear()
    if (this.running.size === 0) return
    const done = Promise.all(this.running)
    let timer: NodeJS.Timeout | undefined
    await Promise.race([done, new Promise((resolve) => (timer = setTimeout(resolve, this.deps.config.graceMs)))])
    clearTimeout(timer)
    this.abort.abort()
    await done
  }

  list(): Draft[] {
    return this.drafts.list()
  }

  create(draft: NewDraft): Draft {
    const created = this.drafts.add(draft)
    this.changed()
    return created
  }

  save(input: SaveDraftInput): Draft {
    const current = this.require(input.id)
    const keys = ['accountId', 'to', 'cc', 'bcc', 'subject', 'text'] as const
    // Saving without a change must not wipe out what the draft says about its last attempt.
    if (keys.every((key) => current[key] === input[key])) {
      if (current.status === 'queued' || current.status === 'sending') throw new UserError(BUSY)
      return current
    }
    if (!this.deps.account(input.accountId)) throw new UserError('This account no longer exists.')
    return this.edited(input.id, this.drafts.save(input))
  }

  addAttachment({ draftId, filename, mimeType, data }: AddDraftAttachmentInput): Draft {
    const bytes = Buffer.from(data, 'base64')
    // Buffer skips whatever is not base64, which would silently damage the file.
    if (bytes.toString('base64') !== data) throw new UserError('This file could not be read. Try to attach it again.')
    this.require(draftId)
    const file = { filename: safeFilename(filename), mimeType: safeMimeType(mimeType), data: bytes }
    const added = this.drafts.addAttachment(draftId, file, (existing) =>
      checkAttachments([...existing, { size: bytes.length }])
    )
    return this.edited(draftId, added)
  }

  removeAttachment({ draftId, attachmentId }: RemoveDraftAttachmentInput): Draft {
    this.require(draftId)
    return this.edited(draftId, this.drafts.removeAttachment(draftId, attachmentId))
  }

  discard(id: number): null {
    this.require(id)
    if (!this.drafts.discard(id)) throw new UserError('This mail is being sent, so it cannot be deleted now.')
    this.clearTimer(id)
    this.changed()
    return null
  }

  send(id: number): Draft {
    const draft = this.require(id)
    if (this.stopping) throw new UserError(CLOSED)
    this.check(draft)
    if (!this.drafts.queue(id, Date.now() + this.deps.config.delayMs)) throw new UserError('This mail is already being sent.')
    this.clearTimer(id)
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id)
        const delivery = this.deliver(id).catch((error: unknown) => {
          // Only the type: a message could contain mail data.
          console.error('Sending failed:', (error as Error)?.name)
        })
        this.running.add(delivery)
        void delivery.finally(() => this.running.delete(delivery))
      }, this.deps.config.delayMs)
    )
    this.changed()
    return this.require(id)
  }

  cancel(id: number): Draft {
    this.require(id)
    if (!this.drafts.unqueue(id, null)) {
      const { status } = this.require(id)
      if (status === 'sending') throw new UserError('It is too late: this mail is already being sent.')
      throw new UserError('This mail is not waiting to be sent.')
    }
    this.clearTimer(id)
    this.changed()
    return this.require(id)
  }

  /** Everything that can be known before connecting. */
  private check(draft: Draft): { account: StoredAccount; sender: string; recipients: Recipients } {
    const account = this.deps.account(draft.accountId)
    if (!account) throw new UserError('This account no longer exists.')
    const state = sendingState(account)
    if (state === 'sign-in-again') throw new UserError(SIGN_IN_TO_SEND)
    if (state === 'no-server') {
      throw new UserError('Mamail does not know the server for sending of this account. Add it in the account settings.')
    }
    const sender = toAscii(account.email)
    if (!sender) throw new UserError(`Mamail cannot send from ${account.email}, because the address has special letters.`)
    const recipients = readRecipients(draft)
    checkAttachments(draft.attachments)
    return { account, sender, recipients }
  }

  private async deliver(id: number): Promise<void> {
    // The one place where a mail is allowed to leave. Whoever does not get the claim does nothing.
    if (!this.drafts.claim(id)) return
    this.changed()
    const draft = this.require(id)
    const { signal } = this.abort

    let account: StoredAccount | null = null
    let messageId: string
    let message: Buffer
    let receipt: SmtpReceipt
    try {
      const checked = this.check(draft)
      account = checked.account
      const { sender, recipients } = checked
      messageId = newMessageId(sender)
      message = await buildMessage({
        messageId,
        from: { name: oneLine(account.senderName), address: sender },
        to: recipients.to,
        cc: recipients.cc,
        subject: oneLine(draft.subject),
        text: draft.text,
        attachments: this.drafts.attachmentData(id),
        ...this.drafts.threading(id)
      })
      let client: SmtpClient | null = null
      const sending = this.deps.withSmtp(account, (next) => {
        if (signal.aborted) throw new ClosedError()
        client = next
        return next.send({ from: sender, to: recipients.all }, message)
      })
      // An open connection knows best how far it got. Without one, nothing was sent.
      const stopped = this.aborted(() => (client ? (client.close(), false) : true))
      receipt = await Promise.race([sending, stopped])
    } catch (error) {
      if (error instanceof UnconfirmedError) this.drafts.release(id, 'unconfirmed', UNCONFIRMED)
      else if (signal.aborted || error instanceof ClosedError) this.drafts.release(id, 'editing', CLOSED)
      else this.drafts.release(id, 'editing', `${NOT_SENT} ${this.explain(error, account)}`)
      this.changed()
      return
    }

    // First of all, so that whatever happens next cannot lead to sending it again.
    this.drafts.finish(id)
    this.changed()
    const ids = [messageId, ...(receipt.serverMessageId ? [receipt.serverMessageId] : [])]
    const warning = await Promise.race([
      this.deps.keepCopy(account, message, ids),
      this.aborted(() => true).catch(() => COPY_UNKNOWN)
    ])
    this.deps.emit({ type: 'mail-sent', draftId: id, accountId: account.id, subject: draft.subject, warning })
  }

  /** Rejects when Mamail is closing and `giveUp` agrees. */
  private aborted(giveUp: () => boolean): Promise<never> {
    const { signal } = this.abort
    const result = new Promise<never>((_, reject) => {
      const check = (): void => {
        if (giveUp()) reject(new ClosedError())
      }
      if (signal.aborted) check()
      else signal.addEventListener('abort', check, { once: true })
    })
    result.catch(() => undefined)
    return result
  }

  private explain(error: unknown, account: StoredAccount | null): string {
    return describeSendFailure(error, {
      provider: account?.provider ?? 'generic',
      email: account?.email ?? '',
      personal: isPersonal(account?.microsoftId ?? null)
    })
  }

  private edited(id: number, done: boolean): Draft {
    // It was there a moment ago, so its state is what stood in the way.
    if (!done) throw new UserError(BUSY)
    this.changed()
    return this.require(id)
  }

  private require(id: number): Draft {
    const draft = this.drafts.get(id)
    if (!draft) throw new UserError(GONE)
    return draft
  }

  private clearTimer(id: number): void {
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
  }

  private changed(): void {
    this.deps.emit({ type: 'drafts-changed' })
  }
}
