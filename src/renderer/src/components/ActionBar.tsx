import type { Folder, MessageAction, MessageSummary } from '@shared/types'

/** Actions that need no further answer; 'move' asks for a folder first. */
export type QuickAction = Exclude<MessageAction['kind'], 'move'>

export interface PossibleActions {
  archive: boolean
  trash: boolean
  move: boolean
  star: 'star' | 'unstar'
  read: 'mark-read' | 'mark-unread'
}

export function possibleActions(messages: MessageSummary[], folders: Map<number, Folder>): PossibleActions {
  const roles = messages.map((message) => folders.get(message.folderId)?.role)
  return {
    archive: roles.some((role) => role !== 'archive' && role !== 'all'),
    trash: roles.some((role) => role !== 'trash'),
    // The engine moves mail only within one account.
    move: new Set(messages.map((message) => message.accountId)).size === 1,
    star: messages.some((message) => !message.flagged) ? 'star' : 'unstar',
    read: messages.some((message) => !message.seen) ? 'mark-read' : 'mark-unread'
  }
}

interface ReplyBarProps {
  /** Whether replying to all reaches more people than replying. */
  canReplyAll: boolean
  onReply: (kind: 'reply' | 'reply-all' | 'forward') => void
}

export function ReplyBar({ canReplyAll, onReply }: ReplyBarProps) {
  return (
    <div className="actions" role="group" aria-label="Answer">
      <button type="button" className="action" title="Reply (r)" onClick={() => onReply('reply')}>Reply</button>
      {canReplyAll && (
        <button type="button" className="action" title="Reply to all (a)" onClick={() => onReply('reply-all')}>Reply all</button>
      )}
      <button type="button" className="action" title="Forward (f)" onClick={() => onReply('forward')}>Forward</button>
    </div>
  )
}

interface ActionBarProps {
  label: string
  messages: MessageSummary[]
  folders: Map<number, Folder>
  onAction: (action: QuickAction) => void
  onMove: () => void
}

export function ActionBar({ label, messages, folders, onAction, onMove }: ActionBarProps) {
  const can = possibleActions(messages, folders)
  return (
    <div className="actions" role="group" aria-label={label}>
      <button type="button" className="action" title="Archive (e)" disabled={!can.archive} onClick={() => onAction('archive')}>
        Archive
      </button>
      <button type="button" className="action" title="Move to trash (#)" disabled={!can.trash} onClick={() => onAction('trash')}>
        Trash
      </button>
      <button
        type="button" className="action" disabled={!can.move} onClick={onMove} aria-label="Move to a folder"
        title={can.move ? 'Move to a folder (m)' : 'Messages can only be moved within one account. Select messages of the same account.'}
      >
        Move
      </button>
      <button
        type="button" className="action" title={can.star === 'star' ? 'Star (s)' : 'Remove star (s)'}
        aria-label={can.star === 'star' ? 'Star' : 'Remove star'} onClick={() => onAction(can.star)}
      >
        {can.star === 'star' ? 'Star' : 'Unstar'}
      </button>
      <button
        type="button" className="action" title={can.read === 'mark-read' ? 'Mark as read (u)' : 'Mark as unread (u)'}
        aria-label={can.read === 'mark-read' ? 'Mark as read' : 'Mark as unread'} onClick={() => onAction(can.read)}
      >
        {can.read === 'mark-read' ? 'Read' : 'Unread'}
      </button>
    </div>
  )
}