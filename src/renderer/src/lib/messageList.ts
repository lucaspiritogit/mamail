import type {
  MessageAction, MessageCursor, MessagePage, MessageSummary, MessageView, MamailApi, Result
} from '@shared/types'
import { settle } from './result'

export interface SearchSource {
  kind: 'search'
  text: string
  accountId?: number
}

/** Everything that can fill the message list. */
export type ListSource = MessageView | SearchSource

type ListApi = Pick<MamailApi, 'listMessages'> & Partial<Pick<MamailApi, 'searchMessages'>>

export interface MessageListState {
  viewKey: string
  status: 'loading' | 'ready' | 'error'
  messages: MessageSummary[]
  next: MessageCursor | null
  error: string | null
  loadingMore: boolean
  moreError: string | null
}

export function viewKey(view: ListSource): string {
  if (view.kind === 'search') return `search:${view.accountId ?? ''}:${view.text}`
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

/** A change the user made that the engine's own data does not show yet. */
interface Patch {
  ids: Set<number>
  action: MessageAction
  /** The engine confirmed it, so the next answer it gives already contains the change. */
  confirmed: boolean
}

export interface PendingChange {
  /** Ends the change: messages in `failed` go back to how they were. */
  finish(failed: readonly number[]): void
}

export function applyFlags(message: MessageSummary, action: MessageAction): MessageSummary {
  switch (action.kind) {
    case 'mark-read': return message.seen ? message : { ...message, seen: true }
    case 'mark-unread': return message.seen ? { ...message, seen: false } : message
    case 'star': return message.flagged ? message : { ...message, flagged: true }
    case 'unstar': return message.flagged ? { ...message, flagged: false } : message
    default: return message
  }
}

/** Whether the action takes a message out of the list because it is in another folder afterwards. */
export function leavesView(view: ListSource, action: MessageAction): boolean {
  if (action.kind === 'trash') return true
  if (action.kind === 'archive') return view.kind !== 'search'
  if (action.kind !== 'move' || view.kind === 'search') return false
  return view.kind !== 'folder' || view.folderId !== action.folderId
}

function matchesFilter(view: ListSource, message: MessageSummary): boolean {
  if (view.kind !== 'unified') return true
  return view.filter === 'all' || (view.filter === 'unread' ? !message.seen : message.flagged)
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
 *
 * `base` is what the engine said. Changes the user just made are kept apart as patches and laid over
 * it, so taking one back never needs a guess about what the list looked like before.
 */
export class MessageListController {
  private readonly api: ListApi
  private readonly pageSize: number
  private readonly listeners = new Set<() => void>()
  private state: MessageListState = { viewKey: '', ...EMPTY }
  private base: MessageSummary[] = []
  private patches: Patch[] = []
  private view: ListSource | null = null
  private generation = 0
  private refreshing = false
  private refreshQueued = false

  constructor(api: ListApi, pageSize = 50) {
    this.api = api
    this.pageSize = pageSize
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getState = (): MessageListState => this.state

  setView(view: ListSource): void {
    if (this.view && viewKey(view) === this.state.viewKey) return
    this.view = view
    void this.loadFirst()
  }

  retry = (): void => {
    if (this.view) void this.loadFirst()
  }

  /** Shows a change at once. The caller says later what really happened. */
  change(ids: readonly number[], action: MessageAction): PendingChange {
    const patch: Patch = { ids: new Set(ids), action, confirmed: false }
    this.patches.push(patch)
    this.update({})
    return {
      finish: (failed) => {
        for (const id of failed) patch.ids.delete(id)
        patch.confirmed = true
        if (patch.ids.size === 0) this.patches = this.patches.filter((item) => item !== patch)
        this.update({})
        void this.refresh()
      }
    }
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
      base: merge(this.base, result.value.messages),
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
    const confirmed = this.confirmedPatches()
    this.base = []
    this.state = { viewKey: viewKey(view), ...EMPTY }
    this.emit()
    const result = await this.request(view, this.pageSize)
    if (generation !== this.generation) return
    if (!result.ok) {
      this.update({ status: 'error', error: result.error })
      return
    }
    this.dropPatches(confirmed)
    this.update({ status: 'ready', base: result.value.messages, next: result.value.next })
    if (this.refreshQueued) void this.refresh()
  }

  private async refreshOnce(view: ListSource, generation: number): Promise<void> {
    const confirmed = this.confirmedPatches()
    const limit = Math.min(200, Math.max(this.pageSize, this.base.length))
    const collected: MessageSummary[] = []
    let before: MessageCursor | undefined
    for (;;) {
      const result = await this.request(view, limit, before)
      // On failure keep what is on screen; the next event tries again.
      if (generation !== this.generation || !result.ok) return
      const { messages, next } = result.value
      collected.push(...messages)
      const oldest = this.base.at(-1)
      const covered = !next || !oldest || compare(next, oldest) >= 0
      if (covered || messages.length === 0) {
        this.dropPatches(confirmed)
        this.update({ base: merge([], collected), next })
        return
      }
      before = next
    }
  }

  /** Only patches confirmed before a request starts are certain to be part of its answer. */
  private confirmedPatches(): Set<Patch> {
    return new Set(this.patches.filter((patch) => patch.confirmed))
  }

  private dropPatches(done: Set<Patch>): void {
    if (done.size > 0) this.patches = this.patches.filter((patch) => !done.has(patch))
  }

  private patched(): MessageSummary[] {
    const { view, patches } = this
    if (!view || patches.length === 0) return this.base
    const messages: MessageSummary[] = []
    for (const original of this.base) {
      let message = original
      let changed = false
      let left = false
      for (const { ids, action } of patches) {
        if (!ids.has(message.id)) continue
        changed = true
        message = applyFlags(message, action)
        left ||= leavesView(view, action)
      }
      if (!changed || (!left && matchesFilter(view, message))) messages.push(message)
    }
    return messages
  }

  private request(view: ListSource, limit: number, before?: MessageCursor): Promise<Result<MessagePage>> {
    if (view.kind === 'search') {
      const { text, accountId } = view
      const search = this.api.searchMessages
      if (!search) return Promise.resolve({ ok: false, error: 'Search is not available.' })
      return settle(
        search({ text, limit, ...(accountId === undefined ? {} : { accountId }), ...(before ? { before } : {}) })
      )
    }
    return settle(this.api.listMessages(before ? { view, limit, before } : { view, limit }))
  }

  private update({ base, ...change }: Partial<Omit<MessageListState, 'messages'>> & { base?: MessageSummary[] }): void {
    if (base) this.base = base
    this.state = { ...this.state, ...change, messages: this.patched() }
    this.emit()
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }
}
