import type { MailEvent } from '@shared/types'

/** Sends the first event at once and folds repeats of it within the window into a single later one. */
export class EventThrottle {
  private readonly pending = new Map<string, { timer: NodeJS.Timeout; again: boolean }>()
  private closed = false

  constructor(
    private readonly send: (event: MailEvent) => void,
    private readonly windowMs: number
  ) {}

  emit(event: MailEvent): void {
    if (this.closed) return
    // Each of these is about a different mail, so none may be folded into another.
    if (event.type === 'mail-sent') return this.send(event)
    const key = 'accountId' in event ? `${event.type}:${event.accountId}` : event.type
    const waiting = this.pending.get(key)
    if (waiting) {
      waiting.again = true
      return
    }
    const entry = {
      again: false,
      timer: setTimeout(() => {
        this.pending.delete(key)
        if (entry.again) this.emit(event)
      }, this.windowMs)
    }
    this.pending.set(key, entry)
    this.send(event)
  }

  close(): void {
    this.closed = true
    for (const { timer } of this.pending.values()) clearTimeout(timer)
    this.pending.clear()
  }
}
