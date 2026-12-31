import { useState, type FormEvent } from 'react'
import type { Folder, MessageSummary } from '@shared/types'
import { countMessages } from '../lib/mailActions'
import { Dialog } from './Dialog'

interface MoveDialogProps {
  messages: MessageSummary[]
  /** Folders of all accounts; only those of the messages' account are offered. */
  folders: Folder[]
  onClose: () => void
  onMove: (folder: Folder) => void
}

export function MoveDialog({ messages, folders, onClose, onMove }: MoveDialogProps) {
  const [filter, setFilter] = useState('')
  const accountId = messages[0]?.accountId
  const isCurrent = (folder: Folder): boolean => messages.every((message) => message.folderId === folder.id)
  const wanted = filter.trim().toLowerCase()
  const targets = folders.filter(
    (folder) => folder.accountId === accountId && folder.role !== 'all' && !isCurrent(folder) &&
      folder.name.toLowerCase().includes(wanted)
  )
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (targets[0] && wanted) onMove(targets[0])
  }
  return (
    <Dialog title={`Move ${countMessages(messages.length)}`} onClose={onClose}>
      <form onSubmit={submit}>
        <label className="field">
          <span>Find a folder</span>
          <input
            data-autofocus type="text" autoComplete="off" spellCheck={false}
            value={filter} onChange={(event) => setFilter(event.target.value)}
          />
        </label>
      </form>
      {targets.length > 0 ? (
        <ul className="folder-choice" aria-label="Folders">
          {targets.map((folder) => (
            <li key={folder.id}>
              <button type="button" className="nav-item" onClick={() => onMove(folder)}>
                <span className="nav-label">{folder.name}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted folder-none" role="status">No other folder has this name.</p>
      )}
      <div className="dialog-actions">
        <button type="button" className="button" onClick={onClose}>Cancel</button>
      </div>
    </Dialog>
  )
}