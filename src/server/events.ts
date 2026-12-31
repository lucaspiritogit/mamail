import type { MailEvent } from '@shared/types'

const HEARTBEAT = 20_000
const MAX_CLIENTS = 20
/** A browser that does not keep up is disconnected. It connects again by itself and reloads. */
const MAX_BUFFER = 64 * 1024

interface Client {
  session: string
  send: (chunk: Uint8Array) => void
  close: () => void
}

/** Sends events to every open browser window as Server-Sent Events. */
export class EventHub {
  private readonly clients = new Set<Client>()
  private readonly encoder = new TextEncoder()
  private readonly timer: NodeJS.Timeout
  private closed = false

  constructor(
    private readonly isActive: (session: string) => boolean,
    heartbeatMs = HEARTBEAT
  ) {
    this.timer = setInterval(() => this.beat(), heartbeatMs)
    this.timer.unref()
  }

  get size(): number {
    return this.clients.size
  }

  emit(event: MailEvent): void {
    this.sendAll(`data: ${JSON.stringify(event)}\n\n`)
  }

  open(session: string): ReadableStream<Uint8Array> {
    let client: Client
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          client = {
            session,
            send: (chunk) => {
              if ((controller.desiredSize ?? 0) < chunk.length) client.close()
              else controller.enqueue(chunk)
            },
            close: () => {
              if (this.clients.delete(client)) controller.close()
            }
          }
          this.clients.add(client)
          client.send(this.encoder.encode('retry: 3000\n\n'))
        },
        cancel: () => void this.clients.delete(client)
      },
      new ByteLengthQueuingStrategy({ highWaterMark: MAX_BUFFER })
    )
    if (this.closed) client!.close()
    if (this.clients.size > MAX_CLIENTS) this.clients.values().next().value?.close()
    return stream
  }

  closeSession(session: string): void {
    for (const client of [...this.clients]) if (client.session === session) client.close()
  }

  close(): void {
    this.closed = true
    clearInterval(this.timer)
    for (const client of [...this.clients]) client.close()
  }

  private beat(): void {
    for (const session of new Set([...this.clients].map((client) => client.session))) {
      if (!this.isActive(session)) this.closeSession(session)
    }
    // Tells proxies that the connection is alive, and finds out when it is not.
    this.sendAll(': keep-alive\n\n')
  }

  private sendAll(text: string): void {
    const chunk = this.encoder.encode(text)
    for (const client of [...this.clients]) client.send(chunk)
  }
}
