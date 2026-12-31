import type { Database } from 'better-sqlite3'
import type { ComposeKind, Draft, DraftAttachment, SaveDraftInput } from '@shared/types'

export interface NewDraft extends Omit<SaveDraftInput, 'id'> {
  kind: ComposeKind
  /** Message-IDs with their angle brackets. */
  inReplyTo: string | null
  references: string[]
  attachments: NewAttachment[]
}

export interface NewAttachment {
  filename: string
  mimeType: string
  data: Buffer
}

export interface Threading {
  inReplyTo: string | null
  references: string[]
}

const DRAFT = `id, account_id AS accountId, kind, recipients_to AS "to", recipients_cc AS cc, recipients_bcc AS bcc, subject,
  text, updated_at AS updatedAt, status, send_at AS sendAt, error`

/** Only these may be changed. The others are waiting to be sent or being sent. */
const EDITABLE = "status IN ('editing', 'unconfirmed')"
/** Other words do not change that an earlier attempt may have worked, so that warning stays. */
const EDITED = "send_at = NULL, error = CASE status WHEN 'unconfirmed' THEN error END"
const UNQUEUED = `status = CASE WHEN error IS NULL THEN 'editing' ELSE 'unconfirmed' END, send_at = NULL,
  error = COALESCE(error, ?)`

/**
 * Drafts and the state of sending them. Every change of state is a single UPDATE that names the state it
 * expects, so that two callers, or two processes, can never both succeed.
 */
export class DraftStore {
  constructor(private readonly db: Database) {}

  list(): Draft[] {
    const files = new Map<number, DraftAttachment[]>()
    const rows = this.db
      .prepare('SELECT draft_id AS draftId, id, filename, mime_type AS mimeType, size FROM draft_attachments ORDER BY id')
      .all() as (DraftAttachment & { draftId: number })[]
    for (const { draftId, ...file } of rows) files.set(draftId, [...(files.get(draftId) ?? []), file])
    const drafts = this.db.prepare(`SELECT ${DRAFT} FROM drafts ORDER BY updated_at DESC, id DESC`).all() as Omit<
      Draft,
      'attachments'
    >[]
    return drafts.map((draft) => ({ ...draft, attachments: files.get(draft.id) ?? [] }))
  }

  get(id: number): Draft | null {
    const draft = this.db.prepare(`SELECT ${DRAFT} FROM drafts WHERE id = ?`).get(id) as
      | Omit<Draft, 'attachments'>
      | undefined
    if (!draft) return null
    const attachments = this.db
      .prepare('SELECT id, filename, mime_type AS mimeType, size FROM draft_attachments WHERE draft_id = ? ORDER BY id')
      .all(id) as DraftAttachment[]
    return { ...draft, attachments }
  }

  add(draft: NewDraft): Draft {
    return this.db.transaction(() => {
      const id = Number(
        this.db
          .prepare(
            `INSERT INTO drafts (account_id, kind, recipients_to, recipients_cc, recipients_bcc, subject, text, in_reply_to,
               reply_references, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            draft.accountId,
            draft.kind,
            draft.to,
            draft.cc,
            draft.bcc,
            draft.subject,
            draft.text,
            draft.inReplyTo,
            draft.references.join(' ') || null,
            Date.now()
          ).lastInsertRowid
      )
      for (const file of draft.attachments) this.insertAttachment(id, file)
      return this.get(id)!
    })()
  }

  save({ id, accountId, to, cc, bcc, subject, text }: SaveDraftInput): boolean {
    return (
      this.db
        .prepare(
          `UPDATE drafts SET account_id = ?, recipients_to = ?, recipients_cc = ?, recipients_bcc = ?, subject = ?, text = ?,
             updated_at = ?, ${EDITED} WHERE id = ? AND ${EDITABLE}`
        )
        .run(accountId, to, cc, bcc, subject, text, Date.now(), id).changes > 0
    )
  }

  /** `fits` sees the attachments that are there already, in the same transaction. */
  addAttachment(draftId: number, file: NewAttachment, fits: (existing: DraftAttachment[]) => void): boolean {
    return this.db.transaction(() => {
      if (!this.touch(draftId)) return false
      fits(this.get(draftId)!.attachments)
      this.insertAttachment(draftId, file)
      return true
    })()
  }

  removeAttachment(draftId: number, attachmentId: number): boolean {
    return this.db.transaction(() => {
      if (!this.touch(draftId)) return false
      this.db.prepare('DELETE FROM draft_attachments WHERE id = ? AND draft_id = ?').run(attachmentId, draftId)
      return true
    })()
  }

  attachmentData(draftId: number): NewAttachment[] {
    return this.db
      .prepare('SELECT filename, mime_type AS mimeType, data FROM draft_attachments WHERE draft_id = ? ORDER BY id')
      .all(draftId) as NewAttachment[]
  }

  threading(draftId: number): Threading {
    const row = this.db
      .prepare('SELECT in_reply_to AS inReplyTo, reply_references AS refs FROM drafts WHERE id = ?')
      .get(draftId) as { inReplyTo: string | null; refs: string | null } | undefined
    return { inReplyTo: row?.inReplyTo ?? null, references: row?.refs?.split(' ') ?? [] }
  }

  /** False while it is being sent. */
  discard(id: number): boolean {
    return this.db.prepare("DELETE FROM drafts WHERE id = ? AND status <> 'sending'").run(id).changes > 0
  }

  queue(id: number, sendAt: number): boolean {
    return (
      this.db
        // An unconfirmed draft keeps its error here, and that brings it back when it is taken out again.
        .prepare(
          `UPDATE drafts SET error = CASE status WHEN 'unconfirmed' THEN error END, status = 'queued', send_at = ?
           WHERE id = ? AND ${EDITABLE}`
        )
        .run(sendAt, id).changes > 0
    )
  }

  /** From here on nobody else can send, change or cancel it. False when somebody was faster. */
  claim(id: number): boolean {
    // On disk before the first byte goes out: after a power failure this must not look like it was never tried.
    this.db.pragma('synchronous = FULL')
    try {
      return (
        this.db.prepare("UPDATE drafts SET status = 'sending', send_at = NULL, error = NULL WHERE id = ? AND status = 'queued'").run(id)
          .changes > 0
      )
    } finally {
      this.db.pragma('synchronous = NORMAL')
    }
  }

  /** Takes a draft out of the queue, back to editing. */
  unqueue(id: number, error: string | null): boolean {
    return (
      this.db
        .prepare(`UPDATE drafts SET ${UNQUEUED} WHERE id = ? AND status = 'queued'`)
        .run(error, id).changes > 0
    )
  }

  /** The end of an attempt that did not, or may not have, worked. */
  release(id: number, status: 'editing' | 'unconfirmed', error: string): void {
    this.db.prepare("UPDATE drafts SET status = ?, error = ? WHERE id = ? AND status = 'sending'").run(status, error, id)
  }

  /** The mail is on its way, so its draft goes. */
  finish(id: number): void {
    this.db.prepare("DELETE FROM drafts WHERE id = ? AND status IN ('sending', 'unconfirmed')").run(id)
  }

  /** Whatever an earlier run of Mamail left behind. */
  recover(queued: string, sending: string): void {
    this.db.transaction(() => {
      this.db
        .prepare(`UPDATE drafts SET ${UNQUEUED} WHERE status = 'queued'`)
        .run(queued)
      this.db.prepare("UPDATE drafts SET status = 'unconfirmed', error = ? WHERE status = 'sending'").run(sending)
    })()
  }

  private touch(id: number): boolean {
    return (
      this.db.prepare(`UPDATE drafts SET updated_at = ?, ${EDITED} WHERE id = ? AND ${EDITABLE}`).run(Date.now(), id)
        .changes > 0
    )
  }

  private insertAttachment(draftId: number, { filename, mimeType, data }: NewAttachment): void {
    this.db
      .prepare('INSERT INTO draft_attachments (draft_id, filename, mime_type, size, data) VALUES (?, ?, ?, ?, ?)')
      .run(draftId, filename, mimeType, data.length, data)
  }
}
