/** First come, first served. Keeps sync and actions of one account from working on the same folders at once. */
export class Lock {
  private held = false
  private readonly queue: (() => void)[] = []

  /** True when somebody is waiting for the holder to finish. */
  get contended(): boolean {
    return this.queue.length > 0
  }

  /** Resolves with the function that gives the lock back. */
  acquire(timeoutMs?: number): Promise<() => void> {
    if (!this.held) {
      this.held = true
      return Promise.resolve(this.releaser())
    }
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const enter = (): void => {
        clearTimeout(timer)
        resolve(this.releaser())
      }
      this.queue.push(enter)
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.queue.splice(this.queue.indexOf(enter), 1)
          reject(new LockTimeout())
        }, timeoutMs)
      }
    })
  }

  private releaser(): () => void {
    let done = false
    return () => {
      if (done) return
      done = true
      const next = this.queue.shift()
      if (next) next()
      else this.held = false
    }
  }
}

export class LockTimeout extends Error {}
