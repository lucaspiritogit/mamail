import { MAX_ATTACHMENT_BYTES, type Draft, type MamailApi, type Result, type SaveDraftInput } from '@shared/types'
import { hasContent, whyNotSent } from './composeChecks'
import { cleanText, formatSize } from './format'
import { plainError, settle } from './result'

export type DraftFields = Omit<SaveDraftInput, 'id'>

export interface Upload {
  key: number
  file: File
  /** 'removing': it was taken out while on its way, and goes as soon as it has arrived. */
  status: 'waiting' | 'uploading' | 'removing' | 'failed'
  error: string | null
}

export interface EditorState {
  fields: DraftFields
  attachments: Draft['attachments']
  uploads: Upload[]
  /** 'failed' lasts until a later attempt works. */
  saving: 'saved' | 'unsaved' | 'saving' | 'failed'
  saveError: string | null
  busy: 'sending' | 'discarding' | null
  /** Why the last thing the user asked for did not happen. */
  problem: string | null
  /** The user wanted to leave, but the text could not be saved. */
  stuck: boolean
  /** Why the last attempt to send failed, from the server. */
  sendError: string | null
  /** It may have been sent already. */
  unconfirmed: boolean
}

type EditorApi = Pick<
  MamailApi, 'saveDraft' | 'addDraftAttachment' | 'removeDraftAttachment' | 'discardDraft' | 'sendDraft'
>

export const SAVE_AFTER = 800
/** Someone who types without a pause is saved at least this often. */
export const SAVE_AT_LEAST = 5000
export const RETRY_AFTER = 5000

/** Reads in the background, also for large files. Rejects for folders and files that are gone. */
export function readBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = String(reader.result)
      const comma = url.indexOf(',')
      resolve(comma < 0 ? '' : url.slice(comma + 1))
    }
    reader.onerror = () => reject(reader.error ?? new Error('unreadable'))
    reader.readAsDataURL(file)
  })
}

/**
 * One open draft. What is on screen is always the truth: answers of the server never change the text.
 * Saves run one after the other, each with the newest text, so an older one can never win.
 */
export class DraftEditor {
  readonly id: number
  readonly kind: Draft['kind']
  /** The account it had when it was opened, and with that the one of an earlier attempt to send. */
  readonly accountId: number
  private readonly api: EditorApi
  private readonly listeners = new Set<() => void>()
  private state: EditorState
  private version = 0
  private savedVersion = 0
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private unsavedSince: number | null = null
  private running: Promise<boolean> | null = null
  private closed = false
  private nextKey = 1
  private uploading = false
  /** Attachment calls run one after the other, because each answers with the whole list. */
  private attachmentQueue: Promise<unknown> = Promise.resolve()
  /** Created just now and never changed, so leaving it behind would only be litter. */
  private untouched: boolean

  constructor(api: EditorApi, draft: Draft, isNew = false) {
    this.api = api
    this.id = draft.id
    this.kind = draft.kind
    this.accountId = draft.accountId
    this.untouched = isNew
    const { accountId, to, cc, bcc, subject, text } = draft
    this.state = {
      fields: { accountId, to, cc, bcc, subject, text },
      attachments: draft.attachments,
      uploads: [],
      saving: 'saved',
      saveError: null,
      busy: null,
      problem: null,
      stuck: false,
      sendError: draft.error,
      unconfirmed: draft.status === 'unconfirmed'
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  getState = (): EditorState => this.state

  get isUntouched(): boolean {
    return this.untouched
  }
  get hasUnsaved(): boolean {
    return !this.closed && this.version !== this.savedVersion
  }
  get isUploading(): boolean {
    return this.state.uploads.some((upload) => upload.status !== 'failed')
  }
  get hasContent(): boolean {
    return this.state.uploads.length > 0 || hasContent({ ...this.state.fields, attachments: this.state.attachments })
  }

  change(change: Partial<DraftFields>): void {
    if (this.state.busy || this.closed) return
    this.version++
    this.untouched = false
    this.update({
      fields: { ...this.state.fields, ...change }, problem: null, stuck: false,
      ...(this.state.saving === 'saved' ? { saving: 'unsaved' } : {})
    })
    const now = Date.now()
    this.unsavedSince ??= now
    this.saveIn(Math.min(SAVE_AFTER, Math.max(0, this.unsavedSince + SAVE_AT_LEAST - now)))
  }

  /** Saves what is not saved yet. False when the newest text is still not on the server. */
  flush(): Promise<boolean> {
    clearTimeout(this.saveTimer)
    this.running ??= this.save().finally(() => {
      this.running = null
    })
    return this.running
  }

  private async save(): Promise<boolean> {
    while (this.version !== this.savedVersion && !this.closed) {
      const { version } = this
      this.unsavedSince = null
      if (this.state.saving !== 'failed') this.update({ saving: 'saving' })
      const result = await settle(this.api.saveDraft({ id: this.id, ...this.state.fields }))
      if (this.closed) return false
      if (!result.ok) {
        this.update({ saving: 'failed', saveError: plainError(result.error) })
        this.saveIn(RETRY_AFTER)
        return false
      }
      // Never backwards: saveNow may have set it back, or a newer save may have finished meanwhile.
      if (version > this.savedVersion) this.savedVersion = version
      this.update({ saving: this.version === version ? 'saved' : 'unsaved', saveError: null, stuck: false })
    }
    return !this.closed
  }

  private saveIn(delay: number): void {
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => void this.flush(), delay)
  }

  /**
   * For a page that is about to go away. It cannot wait for a save that is under way, so the newest
   * text is sent right behind it. If the page stays after all, everything is saved once more in turn.
   */
  saveNow(): void {
    if (!this.hasUnsaved) return
    if (!this.running) return void this.flush()
    void settle(this.api.saveDraft({ id: this.id, ...this.state.fields }))
    this.version++
  }

  /** False when it has to stay open. It then says why. */
  async close(): Promise<boolean> {
    if (this.closed) return true
    if (this.state.busy) return false
    if (this.isUploading) {
      this.update({ problem: 'An attachment is still being uploaded. Wait for it or remove it, then close the draft.' })
      return false
    }
    if ((this.untouched && this.state.uploads.length === 0) || !this.hasContent) {
      this.end()
      void settle(this.api.discardDraft(this.id))
      return true
    }
    if (!(await this.flush())) {
      if (this.closed) return true
      this.update({ stuck: true })
      return false
    }
    this.end()
    return true
  }

  /** Gives up what could not be saved. Only after the user said so. */
  abandon(): void {
    this.end()
  }

  /** The queued draft, or null when it did not work. A second call while one is under way does nothing. */
  async send(): Promise<Draft | null> {
    if (this.state.busy || this.closed) return null
    if (this.isUploading) {
      this.update({ problem: 'Wait until all attachments are uploaded, then send again.' })
      return null
    }
    if (this.state.uploads.length > 0) {
      this.update({ problem: 'An attachment could not be uploaded. Try it again or remove it, then send.' })
      return null
    }
    this.untouched = false
    this.update({ busy: 'sending', problem: null })
    if (!(await this.flush())) {
      this.update({ busy: null, problem: 'This mail was not sent, because its newest text could not be saved.' })
      return null
    }
    // A file that was just removed must be gone before the mail leaves.
    await this.attachmentQueue
    if (this.state.problem) {
      this.update({ busy: null })
      return null
    }
    const result = await settle(this.api.sendDraft(this.id))
    if (!result.ok) {
      this.update({ busy: null, problem: whyNotSent(result.error), sendError: null })
      return null
    }
    this.end()
    return result.value
  }

  async discard(): Promise<boolean> {
    if (this.state.busy || this.closed) return false
    clearTimeout(this.saveTimer)
    this.update({ busy: 'discarding', problem: null })
    await this.running
    clearTimeout(this.saveTimer)
    const result = await settle(this.api.discardDraft(this.id))
    if (!result.ok) {
      this.update({ busy: null, problem: `The draft could not be discarded. ${plainError(result.error)}` })
      if (this.hasUnsaved) this.saveIn(RETRY_AFTER)
      return false
    }
    this.end()
    return true
  }

  attach(files: readonly File[]): void {
    if (this.state.busy || this.closed || files.length === 0) return
    let room = MAX_ATTACHMENT_BYTES - this.attachedBytes()
    const refused: string[] = []
    const added: Upload[] = []
    for (const file of files) {
      if (file.size > room) {
        refused.push(`“${cleanText(file.name)}” (${formatSize(file.size)})`)
        continue
      }
      room -= file.size
      added.push({ key: this.nextKey++, file, status: 'waiting', error: null })
    }
    if (added.length > 0) this.untouched = false
    this.update({
      uploads: [...this.state.uploads, ...added],
      problem: refused.length === 0 ? null
        : `Not attached: ${refused.join(', ')}. All attachments of a mail together can have ${formatSize(MAX_ATTACHMENT_BYTES)}, and ${formatSize(room)} is left.`
    })
    void this.upload()
  }

  attachedBytes(): number {
    const { attachments, uploads } = this.state
    return attachments.reduce((sum, item) => sum + item.size, 0) + uploads.reduce((sum, item) => sum + item.file.size, 0)
  }

  retryUpload(key: number): void {
    this.setUpload(key, { status: 'waiting', error: null })
    void this.upload()
  }

  removeUpload(key: number): void {
    this.update({ problem: null })
    if (this.state.uploads.find((upload) => upload.key === key)?.status === 'uploading') {
      this.setUpload(key, { status: 'removing' })
    } else this.dropUpload(key)
  }

  async removeAttachment(attachmentId: number): Promise<void> {
    if (this.state.busy || this.closed) return
    this.untouched = false
    this.update({ problem: null })
    const result = await this.inTurn(() => this.api.removeDraftAttachment({ draftId: this.id, attachmentId }))
    if (this.closed) return
    if (result.ok) this.update({ attachments: result.value.attachments })
    else this.update({ problem: `The attachment could not be removed. ${plainError(result.error)}` })
  }

  private async upload(): Promise<void> {
    if (this.uploading) return
    this.uploading = true
    for (;;) {
      const next = this.state.uploads.find((upload) => upload.status === 'waiting')
      if (!next || this.closed) break
      const { key, file } = next
      this.setUpload(key, { status: 'uploading' })
      const data = await readBase64(file).catch(() => null)
      const isWanted = (): boolean =>
        this.state.uploads.some((upload) => upload.key === key && upload.status === 'uploading')
      if (this.closed) break
      if (!isWanted()) {
        this.dropUpload(key)
        continue
      }
      if (data === null) {
        this.setUpload(key, { status: 'failed', error: 'This file could not be read. Folders cannot be attached.' })
        continue
      }
      const known = new Set(this.state.attachments.map((item) => item.id))
      const result = await this.inTurn(() =>
        this.api.addDraftAttachment({
          draftId: this.id, filename: file.name, mimeType: file.type || 'application/octet-stream', data
        })
      )
      if (this.closed) break
      if (!result.ok) {
        if (isWanted()) this.setUpload(key, { status: 'failed', error: plainError(result.error) })
        else this.dropUpload(key)
        continue
      }
      const arrived = result.value.attachments.find((item) => !known.has(item.id))
      if (!isWanted() && arrived) {
        this.update({ attachments: result.value.attachments })
        await this.removeAttachment(arrived.id)
        this.dropUpload(key)
      } else {
        this.update({
          attachments: result.value.attachments,
          uploads: this.state.uploads.filter((upload) => upload.key !== key)
        })
      }
    }
    this.uploading = false
  }

  private inTurn(work: () => Promise<Result<Draft>>): Promise<Result<Draft>> {
    const turn = this.attachmentQueue.then(() => settle(work()))
    this.attachmentQueue = turn
    return turn
  }

  private dropUpload(key: number): void {
    this.update({ uploads: this.state.uploads.filter((upload) => upload.key !== key) })
  }

  private setUpload(key: number, change: Partial<Upload>): void {
    this.update({ uploads: this.state.uploads.map((upload) => (upload.key === key ? { ...upload, ...change } : upload)) })
  }

  private end(): void {
    this.closed = true
    clearTimeout(this.saveTimer)
  }

  private update(change: Partial<EditorState>): void {
    this.state = { ...this.state, ...change }
    for (const listener of this.listeners) listener()
  }
}
