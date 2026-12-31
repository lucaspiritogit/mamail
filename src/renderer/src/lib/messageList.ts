import type { MessageCursor, MessagePage, MessageSummary, MessageView, MamailApi, Result } from '@shared/types'
import { settle } from './result'

export interface MessageListState {
  viewKey: string
  status: 'loading' | 'ready' | 'error'
  messages: MessageSummary[]
  next: MessageCursor | null
  error: string | null
  loadingMore: boolean
  moreError: string | null
}

export function viewKey(view: MessageView): string {
  return view.kind === 'unified' ? `unified:${view.filter}` : `folder:${view.folderId}`
}

/** Negative when a comes before b in the list (newest first). */
function compare(a: MessageCursor, b: MessageCursor): number {
  return b.date - a.date || b.id - a.id
}

function olderCursor(a: MessageCursor | null, b: MessageCursor | null): MessageCursor | null {
  // null means the end was reached, which is older than any cursor.
  if (!a || !b) return null
  return compare(a, b) > 0 ? a : b
}

function merge(current: MessageSummary[], added: MessageSummary[]): MessageSummary[] {
  const byId = new Map(added.map((message) => [message.id, message]))
  // Rows already shown win: a refresh may have updated them after this page was requested.
  for (const message of current) byId.set(message.id, message)
  return [...byId.values()].sort(compare)
}

const EMPTY: Omit<MessageListState, 'viewKey'> = {
  status: 'loading',
  messages: [],
  next: null,
  error: null,
  loadingMore: false,
  moreError: null
}

/**
 * Loads, pages and refreshes one message view at a time. Every request remembers the generation it
 * started in; answers from an earlier generation belong to a view the user has left and are dropped.
 */
export class MessageListController {
  private readonly api: Pick<MamailApi, 'listMessages'>
  private readonly pageSize: number
  private readonly listeners = new Set<() => void>()
  private state: MessageListState = { viewKey: '', ...EMPTY }
  private view: MessageView | null = null
  private generation = 0
  private refreshing = false
  private refreshQueued = false

  constructor(api: Pick<MamailApi, 'listMessages'>, pageSize = 50) {
    this.api = api
    this.pageSize = pageSize
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getState = (): MessageListState => this.state

  setView(view: MessageView): void {
    if (this.view && viewKey(view) === this.state.viewKey) return
    this.view = view
    void this.loadFirst()
  }

  retry = (): void => {
    if (this.view) void this.loadFirst()
  }

  loadMore = async (): Promise<void> => {
    const { status, next, loadingMore } = this.state
    if (!this.view || status !== 'ready' || !next || loadingMore) return
    const generation = this.generation
    this.update({ loadingMore: true, moreError: null })
    const result = await this.request(this.view, this.pageSize, next)
    if (generation !== this.generation) return
    if (!result.ok) {
      this.update({ loadingMore: false, moreError: result.error })
      return
    }
    this.update({
      loadingMore: false,
      messages: merge(this.state.messages, result.value.messages),
      next: olderCursor(this.state.next, result.value.next)
    })
  }

  /** Re-reads everything that is loaded and swaps it in at once, so the list never shrinks or flashes. */
  refresh = async (): Promise<void> => {
    if (!this.view) return
    if (this.state.status === 'error') return this.loadFirst()
    if (this.refreshing || this.state.status === 'loading') {
      this.refreshQueued = true
      return
    }
    const generation = this.generation
    this.refreshing = true
    do {
      this.refreshQueued = false
      await this.refreshOnce(this.view, generation)
      if (generation !== this.generation) return
    } while (this.refreshQueued)
    this.refreshing = false
  }

  private async loadFirst(): Promise<void> {
    const view = this.view!
    const generation = ++this.generation
    this.refreshing = false
    this.refreshQueued = false
    this.state = { viewKey: viewKey(view), ...EMPTY }
    this.emit()
    const result = await this.request(view, this.pageSize)
    if (generation !== this.generation) return
    if (!result.ok) {
      this.update({ status: 'error', error: result.error })
      return
    }
    this.update({ status: 'ready', messages: result.value.messages, next: result.value.next })
    if (this.refreshQueued) void this.refresh()
  }

  private async refreshOnce(view: MessageView, generation: number): Promise<void> {
    const limit = Math.min(200, Math.max(this.pageSize, this.state.messages.length))
    const collected: MessageSummary[] = []
    let before: MessageCursor | undefined
    for (;;) {
      const result = await this.request(view, limit, before)
      // On failure keep what is on screen; the next event tries again.
      if (generation !== this.generation || !result.ok) return
      const { messages, next } = result.value
      collected.push(...messages)
      const oldest = this.state.messages.at(-1)
      const covered = !next || !oldest || compare(next, oldest) >= 0
      if (covered || messages.length === 0) {
        this.update({ messages: merge([], collected), next })
        return
      }
      before = next
    }
  }

  private request(view: MessageView, limit: number, before?: MessageCursor): Promise<Result<MessagePage>> {
    return settle(this.api.listMessages(before ? { view, limit, before } : { view, limit }))
  }

  private update(change: Partial<MessageListState>): void {
    this.state = { ...this.state, ...change }
    this.emit()
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }
}
