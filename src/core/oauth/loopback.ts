import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { OAuthError, SignInCancelled } from './errors'

const page = (title: string, text: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
  `<title>Mamail</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:20vh auto;max-width:32em;padding:0 1em;` +
  `text-align:center;color-scheme:light dark}</style></head><body><h1>${title}</h1><p>${text}</p></body></html>`

// Fixed texts: nothing from the request is ever repeated in an answer.
const DONE = page('You can close this window', 'Go back to Mamail to continue.')
const REFUSED = page('Nothing to see here', 'This address is only used while signing in to Mamail.')

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  connection: 'close'
}

/** Takes the same time wherever the values differ, and whatever their lengths are. */
export function sameSecret(a: string, b: string): boolean {
  const digest = (value: string): Buffer => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(a), digest(b))
}

function listen(server: Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host, port, exclusive: true, ipv6Only: host === '::1' }, () => {
      server.off('error', reject)
      server.on('error', () => {})
      resolve((server.address() as AddressInfo).port)
    })
  })
}

const NO_IPV6 = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EINVAL'])

/** Browsers may resolve localhost to either loopback address, so the same port is taken on both. */
async function listenOnLoopback(handler: RequestListener): Promise<{ port: number; servers: Server[] }> {
  // Other apps on localhost may have left many cookies, which all share the host name.
  const create = (): Server => createServer({ maxHeaderSize: 128 * 1024 }, handler)
  for (let attempt = 0; attempt < 20; attempt++) {
    const v4 = create()
    const v6 = create()
    const port = await listen(v4, '127.0.0.1', 0)
    try {
      await listen(v6, '::1', port)
      return { port, servers: [v4, v6] }
    } catch (error) {
      if (NO_IPV6.has((error as NodeJS.ErrnoException).code ?? '')) return { port, servers: [v4] }
      // Another program has this port on the other address and would receive the code. Take a new one.
      v4.close()
    }
  }
  throw new Error('No free loopback port')
}

export interface LoopbackAnswer {
  code: string | null
  error: string | null
  description: string | null
}

export interface Loopback {
  redirectUri: string
  /** Settles once: with the first answer that carries the right state, or when cancelled or too late. */
  answer: Promise<LoopbackAnswer>
  close: () => void
}

/** A web server for exactly one redirect, reachable from this computer only. */
export async function openLoopback(state: string, timeoutMs: number, signal: AbortSignal): Promise<Loopback> {
  let settle!: { resolve: (answer: LoopbackAnswer) => void; reject: (error: Error) => void }
  const answer = new Promise<LoopbackAnswer>((resolve, reject) => (settle = { resolve, reject }))
  // The caller may still be busy opening the browser when this fails.
  answer.catch(() => {})
  let origin = ''
  let done = false

  const handler: RequestListener = (request, response) => {
    const refuse = (status: number): void => void response.writeHead(status, HEADERS).end(REFUSED)
    // A foreign host name here means that a web page points its own domain at this computer.
    if (`http://${request.headers.host}` !== origin) return refuse(400)
    const url = URL.canParse(request.url ?? '', origin) ? new URL(request.url!, origin) : null
    if (!url || url.origin !== origin || url.pathname !== '/') return refuse(404)
    if (request.method !== 'GET') return refuse(405)
    const code = url.searchParams.get('code')
    const error = url.searchParams.get('error')
    // Keep waiting after a wrong state: any web page could send one, and must not end the sign-in.
    if (done || !sameSecret(url.searchParams.get('state') ?? '', state) || (!code && !error)) return refuse(400)
    done = true
    response.on('close', close)
    response.writeHead(200, HEADERS).end(DONE)
    settle.resolve({ code, error, description: url.searchParams.get('error_description') })
  }

  const { port, servers } = await listenOnLoopback(handler)
  // Also the redirect URI. It must stay without a path or trailing slash: personal Microsoft accounts
  // (login.live.com) reject anything but the registered http://localhost plus a port. The answer comes to "/".
  origin = `http://localhost:${port}`

  const cancel = (): void => {
    settle.reject(new SignInCancelled())
    close()
  }
  const timer = setTimeout(() => {
    settle.reject(new OAuthError('server', 'The sign-in was not finished in time, so it was stopped. Try again.'))
    close()
  }, timeoutMs)
  function close(): void {
    done = true
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    for (const server of servers) {
      server.close()
      server.closeIdleConnections()
      // Leaves a moment to deliver the closing page.
      setTimeout(() => server.closeAllConnections(), 1000).unref()
    }
  }
  if (signal.aborted) cancel()
  else signal.addEventListener('abort', cancel, { once: true })

  return { redirectUri: origin, answer, close }
}
