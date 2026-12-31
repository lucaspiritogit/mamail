import type { ActionResult, MailEvent, MamailApi, MessageAction, MessageSummary, Result } from '@shared/types'
import type { MessageListController } from './messageList'
import { cleanText } from './format'
import { plainError, settle } from './result'

/** The most messages the engine takes at once. */
const BATCH = 200

export interface UndoOffer {
  /** One per batch, in the order they were done. */
  activityIds: number[]
  /** The messages that were changed. */
  messageIds: number[]
  text: string
  action: MessageAction['kind']
}

export interface ActionOutcome {
  /** Null when there is nothing to take back. */
  undo: UndoOffer | null
  failed: number[]
  /** Which messages did not change and why, in plain words. */
  problem: string | null
}

const DONE: Record<MessageAction['kind'], string> = {
  'mark-read': 'Marked as read',
  'mark-unread': 'Marked as unread',
  star: 'Starred',
  unstar: 'Star removed',
  archive: 'Archived',
  trash: 'Moved to trash',
  move: 'Moved'
}
const NOT_DONE: Record<MessageAction['kind'], string> = {
  'mark-read': 'marked as read',
  'mark-unread': 'marked as unread',
  star: 'starred',
  unstar: 'unstarred',
  archive: 'archived',
  trash: 'moved to trash',
  move: 'moved'
}

export const countMessages = (count: number): string => (count === 1 ? '1 message' : `${count} messages`)

export function describeDone(kind: MessageAction['kind'], count: number, target?: string | null): string {
  const what = kind === 'move' && target ? `Moved to ${target}` : DONE[kind]
  return count === 1 ? what : `${what}: ${countMessages(count)}`
}

function describeFailure(action: MessageAction, messages: MessageSummary[], failed: Map<number, string>): string {
  const lost = messages.filter((message) => failed.has(message.id))
  const names = lost.slice(0, 3).map((message) => `“${cleanText(message.subject) || '(No subject)'}”`)
  const rest = lost.length > 3 ? ` and ${lost.length - 3} more` : ''
  const reasons = [...new Set([...failed.values()].map(plainError))].slice(0, 2).join(' ')
  return `Could not be ${NOT_DONE[action.kind]}: ${names.join(', ')}${rest}. ${reasons}`
}

/**
 * Runs mail actions one after the other, so that two quick changes to one message cannot overtake each
 * other. The list shows each change at once and takes back what the server refused.
 */
export class MailActions {
  private readonly api: Pick<MamailApi, 'applyAction' | 'undoAction'>
  private readonly list: MessageListController
  private queue: Promise<unknown> = Promise.resolve()

  constructor(api: Pick<MamailApi, 'applyAction' | 'undoAction'>, list: MessageListController) {
    this.api = api
    this.list = list
  }

  apply(messages: MessageSummary[], action: MessageAction, target?: string): Promise<ActionOutcome> {
    const change = this.list.change(messages.map((message) => message.id), action)
    return this.inTurn(async () => {
      const failed = new Map<number, string>()
      const activityIds: number[] = []
      let changed = 0
      for (let start = 0; start < messages.length; start += BATCH) {
        const messageIds = messages.slice(start, start + BATCH).map((message) => message.id)
        const result = await settle(this.api.applyAction({ messageIds, action }))
        if (!result.ok) {
          for (const id of messageIds) failed.set(id, result.error)
          continue
        }
        for (const { messageId, error } of result.value.failed) failed.set(messageId, error)
        if (result.value.activityId !== null) activityIds.push(result.value.activityId)
        changed += result.value.changed
      }
      change.finish([...failed.keys()])
      return {
        undo: activityIds.length
          ? {
              activityIds,
              messageIds: messages.map((message) => message.id).filter((id) => !failed.has(id)),
              text: describeDone(action.kind, changed, target),
              action: action.kind
            }
          : null,
        failed: [...failed.keys()],
        problem: failed.size ? describeFailure(action, messages, failed) : null
      }
    })
  }

  /** Returns what went wrong, or null. */
  undo(activityIds: readonly number[]): Promise<string | null> {
    return this.inTurn(async () => {
      const results: Result<ActionResult>[] = []
      for (const id of [...activityIds].reverse()) results.push(await settle(this.api.undoAction(id)))
      void this.list.refresh()
      const error = results.find((result) => !result.ok)
      if (error && !error.ok) return `This could not be undone. ${plainError(error.error)}`
      const failed = results.flatMap((result) => (result.ok ? result.value.failed : []))
      if (failed.length === 0) return null
      return `${countMessages(failed.length)} could not be changed back. ${plainError(failed[0]!.error)}`
    })
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.queue.then(work)
    this.queue = turn.catch(() => undefined)
    return turn
  }
}

/** The message to open when some rows leave the list: the next one, or else the one before. */
export function nextAfter(messages: MessageSummary[], openId: number, leaving: ReadonlySet<number>): MessageSummary | null {
  const index = messages.findIndex((message) => message.id === openId)
  if (index < 0) return null
  return (
    messages.slice(index + 1).find((message) => !leaving.has(message.id)) ??
    messages.slice(0, index).findLast((message) => !leaving.has(message.id)) ??
    null
  )
}

/** Whether an event can change what a list shows. Undefined means a list across all accounts. */
export const concernsList = (event: MailEvent, accountId: number | undefined): boolean =>
  event.type === 'messages-changed' && (accountId === undefined || accountId === event.accountId)

export const AUTO_READ_AFTER = 2000

/**
 * Marks a message as read once it has been open for a moment. It decides once per opening: when the
 * owner changes or takes back the read state, the open message is left alone from then on.
 */
export class AutoRead {
  private timer: ReturnType<typeof setTimeout> | undefined
  private openId: number | null = null

  /** Call when a message is shown, and with null when none is. */
  open(id: number | null, markRead: (id: number) => void): void {
    if (id === this.openId) return
    this.close()
    this.openId = id
    if (id === null) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      markRead(id)
    }, AUTO_READ_AFTER)
  }

  /** The owner decided about the read state. */
  leaveAlone(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  close(): void {
    this.leaveAlone()
    this.openId = null
  }
}
