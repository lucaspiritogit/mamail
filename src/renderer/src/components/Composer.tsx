import {
  useEffect, useId, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent, type KeyboardEvent
} from 'react'
import { MAX_ATTACHMENT_BYTES, type Account, type Draft } from '@shared/types'
import { forgotten, rememberSender, whyNotSent } from '../lib/composeChecks'
import type { DraftEditor } from '../lib/draftEditor'
import { hasFiles } from '../lib/fileDrop'
import { cleanText, formatSize } from '../lib/format'
import { hasRecipient } from '../lib/recipients'
import { ClipIcon, Glyph, Spinner } from './Marks'
import { RecipientField } from './RecipientField'

/** Where the caret starts. Null leaves the focus alone, for a draft that opens by itself. */
export type ComposeFocus = 'to' | 'text' | null

interface ComposerProps {
  /** Mount it with a key per editor. */
  editor: DraftEditor
  accounts: Account[]
  focus: ComposeFocus
  onClose: () => void
  onSent: (draft: Draft) => void
  onDiscarded: () => void
  /** Closes the composer although its text is not saved. */
  onAbandon: () => void
  onSettings: (account: Account) => void
  onSignInAgain: (account: Account) => void
  /** Undefined when the account has no known folder for sent mail. */
  onShowSent: (() => void) | undefined
}

type Question = { kind: 'send'; missing: string[] } | { kind: 'discard' }

const KIND_TITLE = { new: 'New mail', reply: 'Reply', 'reply-all': 'Reply to all', forward: 'Forward' }
const WHY_NOT = { 'sign-in-again': 'sign in again to send', 'no-server': 'sending is not set up' }

export function Composer({
  editor, accounts, focus, onClose, onSent, onDiscarded, onAbandon, onSettings, onSignInAgain, onShowSent
}: ComposerProps) {
  const state = useSyncExternalStore(editor.subscribe, editor.getState)
  const { fields, attachments, uploads, busy, unconfirmed } = state
  const [showCopies, setShowCopies] = useState(false)
  const [question, setQuestion] = useState<Question | null>(null)
  const [needsRecipient, setNeedsRecipient] = useState(false)
  const [dropping, setDropping] = useState(false)
  const to = useRef<HTMLInputElement>(null)
  const cc = useRef<HTMLInputElement>(null)
  const subject = useRef<HTMLInputElement>(null)
  const text = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const id = useId()

  useEffect(() => {
    if (focus === 'to') to.current?.focus()
    if (focus !== 'text') return
    text.current?.focus()
    // Above the quoted text, where an answer begins.
    text.current?.setSelectionRange(0, 0)
  }, [focus])

  const account = accounts.find((item) => item.id === fields.accountId)
  const ready = accounts.filter((item) => item.sending === 'ready')
  const showFrom = ready.length > 1 || account?.sending !== 'ready'
  const copiesShown = showCopies || fields.cc !== '' || fields.bcc !== ''
  const locked = busy !== null

  const send = async (): Promise<void> => {
    setQuestion(null)
    const draft = await editor.send()
    if (!draft) return
    rememberSender(draft.accountId)
    onSent(draft)
  }
  const askToSend = (): void => {
    if (locked || question?.kind === 'send') return
    if (![fields.to, fields.cc, fields.bcc].some(hasRecipient)) {
      setNeedsRecipient(true)
      setQuestion(null)
      to.current?.focus()
      return
    }
    // The notice about the account is on screen already.
    if (account?.sending !== 'ready') return document.getElementById(`${id}-account`)?.focus()
    const missing = forgotten(fields, attachments.length + uploads.length)
    if (missing.length > 0 || unconfirmed) setQuestion({ kind: 'send', missing })
    else void send()
  }
  const keepEditing = (): void => {
    const target = question?.kind === 'send' && question.missing.includes('subject') ? subject : text
    setQuestion(null)
    target.current?.focus()
  }
  const discard = async (): Promise<void> => {
    setQuestion(null)
    if (await editor.discard()) onDiscarded()
  }
  const askToDiscard = (): void => {
    if (locked) return
    if (editor.isUntouched || !editor.hasContent) void discard()
    else setQuestion({ kind: 'discard' })
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey) {
      // Also stops the key from pressing the button that has the focus.
      event.preventDefault()
      if (!event.repeat) askToSend()
    } else if (event.key === 'Escape' && question) {
      event.preventDefault()
      keepEditing()
    }
  }

  const onDrag = (event: DragEvent): void => {
    if (!hasFiles(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = locked ? 'none' : 'copy'
    if (!locked) setDropping(true)
  }
  const onDrop = (event: DragEvent): void => {
    if (!hasFiles(event.dataTransfer)) return
    event.preventDefault()
    setDropping(false)
    editor.attach([...event.dataTransfer.files])
  }
  const onPaste = (event: ClipboardEvent): void => {
    const { files, types } = event.clipboardData
    // Office programs add a picture of the text they copy. The text is what is wanted then.
    if (files.length === 0 || (types.includes('text/html') && types.includes('text/plain'))) return
    event.preventDefault()
    editor.attach([...files])
  }

  const uploading = uploads.find((upload) => upload.status === 'uploading')
  const attached = editor.attachedBytes()

  return (
    <main
      className={`reading composer${dropping ? ' dropping' : ''}`} aria-label={KIND_TITLE[editor.kind]} tabIndex={-1}
      onKeyDown={onKeyDown} onDragEnter={onDrag} onDragOver={onDrag} onDrop={onDrop} onPaste={onPaste}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false)
      }}
    >
      <div className="toolbar">
        <button type="button" className="action back-button" aria-label="Back, and keep the draft" onClick={onClose}>
          <Glyph>‹</Glyph>
        </button>
        <button
          type="button" className="button primary" title="Send (Ctrl+Enter)" aria-keyshortcuts="Control+Enter Meta+Enter"
          disabled={locked} onClick={askToSend}
        >
          {busy === 'sending' ? 'Sending…' : 'Send'}
        </button>
        <button type="button" className="action" title="Attach files" disabled={locked} onClick={() => fileInput.current?.click()}>
          Attach
        </button>
        <button type="button" className="action" title="Discard this draft" disabled={locked} onClick={askToDiscard}>
          Discard
        </button>
        <span className={`save-state${state.saving === 'failed' ? ' failed' : ''}`}>
          {state.saving === 'failed' ? 'Not saved' : state.saving !== 'saved' ? 'Saving…' : editor.isUntouched ? '' : 'Saved'}
        </span>
        <button
          type="button" className="icon-button close-button" aria-label="Close, and keep the draft" title="Close, and keep the draft"
          onClick={onClose}
        >
          <Glyph>×</Glyph>
        </button>
        <input
          ref={fileInput} type="file" multiple hidden
          onChange={(event) => {
            editor.attach([...(event.target.files ?? [])])
            // Otherwise the same file could not be chosen again.
            event.target.value = ''
          }}
        />
      </div>

      <div className="compose-body">
        {question && (
          <Ask
            text={question.kind === 'discard' ? 'Discard this draft? It is deleted for good.' : sendQuestion(question.missing, unconfirmed)}
            yes={question.kind === 'discard' ? 'Discard draft' : unconfirmed ? 'Send again' : 'Send anyway'}
            danger={question.kind === 'discard' || unconfirmed}
            onYes={() => void (question.kind === 'discard' ? discard() : send())} onNo={keepEditing}
          />
        )}
        {state.saveError !== null && (
          <div className="compose-note bad" role="alert">
            <p><strong>Your newest text is not saved.</strong> {state.saveError} Mamail keeps trying while this stays open.</p>
            {state.stuck && (
              <div className="note-actions">
                <button type="button" className="button small" onClick={onClose}>Try again and close</button>
                <button type="button" className="button small danger" onClick={onAbandon}>Close without saving</button>
              </div>
            )}
          </div>
        )}
        {state.problem && <p className="compose-note bad" role="alert">{state.problem}</p>}
        {unconfirmed ? (
          <div className="compose-note bad" role="alert">
            <p>
              <strong>This mail may have been sent.</strong>{' '}
              {state.sendError ?? 'Mamail does not know. Look in the Sent folder before you send it again.'}
              {' '}If it is there, discard this draft.
            </p>
            {onShowSent && (
              <div className="note-actions">
                <button type="button" className="button small" onClick={onShowSent}>Open the Sent folder</button>
              </div>
            )}
          </div>
        ) : (
          state.sendError !== null && (
            <p className="compose-note bad" role="alert"><strong>This mail was not sent.</strong> {whyNotSent(state.sendError)}</p>
          )
        )}

        {showFrom && (
          <div className="compose-row">
            <label htmlFor={`${id}-from`}>From</label>
            <select
              id={`${id}-from`} value={fields.accountId} disabled={locked}
              onChange={(event) => editor.change({ accountId: Number(event.target.value) })}
            >
              {!account && <option value={fields.accountId}>Removed account</option>}
              {accounts.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label === item.email ? item.email : `${item.label} (${item.email})`}
                  {item.sending === 'ready' ? '' : `: ${WHY_NOT[item.sending]}`}
                </option>
              ))}
            </select>
            {account && (
              <button type="button" className="row-button" title={`Sending settings of ${account.label}`} onClick={() => onSettings(account)}>
                Settings
              </button>
            )}
          </div>
        )}
        {account && account.sending !== 'ready' && (
          <div className="compose-note" id={`${id}-account`} tabIndex={-1} role="note">
            <p>
              {account.sending === 'sign-in-again'
                ? `Microsoft has not allowed Mamail to send from ${account.label} yet. Sign in once more to allow it.`
                : `Mamail does not know the server that sends mail for ${account.label}.`}
            </p>
            <div className="note-actions">
              {account.sending === 'sign-in-again' ? (
                <button type="button" className="button small" onClick={() => onSignInAgain(account)}>Sign in again</button>
              ) : (
                <button type="button" className="button small" onClick={() => onSettings(account)}>Set up sending</button>
              )}
            </div>
          </div>
        )}
        <RecipientField
          label="To" inputRef={to} value={fields.to} readOnly={locked}
          onChange={(value) => {
            setNeedsRecipient(false)
            editor.change({ to: value })
          }}
        >
          {!copiesShown && (
            <button
              type="button" className="row-button" aria-label="Add Cc and Bcc"
              onClick={() => {
                setShowCopies(true)
                requestAnimationFrame(() => cc.current?.focus())
              }}
            >
              Cc/Bcc
            </button>
          )}
        </RecipientField>
        {needsRecipient && <p className="compose-note bad" role="alert">Add at least one recipient.</p>}
        {copiesShown && (
          <>
            <RecipientField label="Cc" inputRef={cc} value={fields.cc} readOnly={locked} onChange={(value) => keepCopies({ cc: value })} />
            <RecipientField label="Bcc" value={fields.bcc} readOnly={locked} onChange={(value) => keepCopies({ bcc: value })} />
          </>
        )}
        <div className="compose-row">
          <label htmlFor={`${id}-subject`}>Subject</label>
          <input
            ref={subject} id={`${id}-subject`} type="text" autoComplete="off" value={fields.subject} readOnly={locked}
            onChange={(event) => editor.change({ subject: event.target.value })}
          />
        </div>
        {(attachments.length > 0 || uploads.length > 0) && (
          <div className="compose-files">
            <ul className="attachments" aria-label="Attachments">
              {attachments.map((file) => (
                <li key={`a${file.id}`}>
                  <ClipIcon />
                  <span className="attachment-name">{cleanText(file.filename) || 'Unnamed file'}</span>
                  <span className="muted">{formatSize(file.size)}</span>
                  <button
                    type="button" className="icon-button" aria-label={`Remove ${cleanText(file.filename) || 'unnamed file'}`}
                    disabled={locked} onClick={() => void editor.removeAttachment(file.id)}
                  >
                    <Glyph>×</Glyph>
                  </button>
                </li>
              ))}
              {uploads.map(({ key, file, status, error }) => (
                <li key={`u${key}`} className={status === 'failed' ? 'failed' : undefined}>
                  {status === 'uploading' ? <Spinner /> : <ClipIcon />}
                  <span className="attachment-name">{cleanText(file.name) || 'Unnamed file'}</span>
                  <span className="muted">
                    {{ waiting: 'Waiting', uploading: `Uploading ${formatSize(file.size)}`, removing: 'Removing…', failed: 'Not attached' }[status]}
                  </span>
                  {status === 'failed' && (
                    <button type="button" className="button small" onClick={() => editor.retryUpload(key)}>Try again</button>
                  )}
                  {status !== 'removing' && (
                    <button
                      type="button" className="icon-button" aria-label={`Remove ${cleanText(file.name) || 'unnamed file'}`}
                      onClick={() => editor.removeUpload(key)}
                    >
                      <Glyph>×</Glyph>
                    </button>
                  )}
                  {error && <span className="upload-error" role="alert">{error}</span>}
                </li>
              ))}
            </ul>
            <p className="files-total">{formatSize(attached)} of {formatSize(MAX_ATTACHMENT_BYTES)}</p>
          </div>
        )}
        <span className="visually-hidden" role="status">{uploading ? `Uploading ${cleanText(uploading.file.name)}` : ''}</span>
        <textarea
          ref={text} className="compose-text" aria-label="Message" value={fields.text} readOnly={locked}
          onChange={(event) => editor.change({ text: event.target.value })}
        />
      </div>
      {dropping && <div className="drop-hint" aria-hidden="true">Drop to attach</div>}
    </main>
  )

  /** Emptying a field must not take it away under the caret. */
  function keepCopies(change: { cc: string } | { bcc: string }): void {
    setShowCopies(true)
    editor.change(change)
  }
}

function sendQuestion(missing: string[], unconfirmed: boolean): string {
  const parts: string[] = []
  if (unconfirmed) parts.push('This mail may have been sent already, so it could arrive twice.')
  if (missing.includes('subject')) parts.push('The subject is empty.')
  if (missing.includes('attachment')) parts.push('The text mentions an attachment, but nothing is attached.')
  parts.push(unconfirmed ? 'Send it again?' : 'Send anyway?')
  return parts.join(' ')
}

interface AskProps {
  text: string
  yes: string
  danger: boolean
  onYes: () => void
  onNo: () => void
}

/** One question in place. The answer that changes nothing has the focus. */
function Ask({ text, yes, danger, onYes, onNo }: AskProps) {
  const id = useId()
  const no = useRef<HTMLButtonElement>(null)
  useEffect(() => no.current?.focus(), [text])
  return (
    <div className="compose-note ask" role="alertdialog" aria-labelledby={id}>
      <p id={id}>{text}</p>
      <div className="note-actions">
        <button ref={no} type="button" className="button small" onClick={onNo}>Keep editing</button>
        <button type="button" className={`button small ${danger ? 'danger' : 'primary'}`} onClick={onYes}>{yes}</button>
      </div>
    </div>
  )
}
