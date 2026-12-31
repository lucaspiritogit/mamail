import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createAdaptorServer } from '@hono/node-server'
import type { createApp } from './app'

const CLOSE_TIMEOUT = 2000
/** Enough for a full attachment over a slow line. Only somebody who is logged in may send that much. */
const REQUEST_TIMEOUT = 10 * 60_000

export interface Listening {
  port: number
  close: () => Promise<void>
}

/** Takes the first of the ports that is free. */
export async function listen(app: ReturnType<typeof createApp>, host: string, ports: number[]): Promise<Listening> {
  const server = createAdaptorServer({
    fetch: app.fetch as Parameters<typeof createAdaptorServer>[0]['fetch'],
    // This module also runs inside the desktop app, whose globals should stay as they are.
    overrideGlobalObjects: false,
    serverOptions: { maxHeaderSize: 32 * 1024, headersTimeout: 15_000, requestTimeout: REQUEST_TIMEOUT }
  }) as Server

  let failure: unknown = new Error('No port given')
  for (const port of ports) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host, port, exclusive: true }, () => {
          server.off('error', reject)
          resolve()
        })
      })
      server.on('error', (error) => console.error('HTTP server error:', error.name))
      return {
        port: (server.address() as AddressInfo).port,
        close: () =>
          new Promise((resolve) => {
            const timer = setTimeout(() => server.closeAllConnections(), CLOSE_TIMEOUT)
            server.close(() => {
              clearTimeout(timer)
              resolve()
            })
            server.closeIdleConnections()
          })
      }
    } catch (error) {
      failure = error
      if (!['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) break
    }
  }
  throw failure
}
