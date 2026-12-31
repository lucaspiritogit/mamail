import type { HttpBindings } from '@hono/node-server'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { BlockList } from 'node:net'
import { API_METHODS, type ApiMethod, type Result } from '@shared/types'
import { dispatch, type ApiHandlers } from '../core/api'
import { MAX_ATTACHMENT_BASE64 } from '../core/validate'
import { MAX_PASSWORD, MIN_PASSWORD, type OwnerAuth, type Session } from './auth'
import type { EventHub } from './events'
import { clientAddress, plainAddress, type LoginLimiter } from './rate-limit'
import type { StaticFile } from './static'

const KILOBYTE = 1024
const MAX_API_BODY = 256 * KILOBYTE
/** For addDraftAttachment only: one file in base64, and its name. */
const MAX_ATTACHMENT_BODY = MAX_ATTACHMENT_BASE64 + 32 * KILOBYTE
const MAX_LOGIN_BODY = 8 * KILOBYTE
const MAX_MCP_BODY = 1024 * KILOBYTE

/** The policy of src/renderer/index.html as a header. Mail is shown in an iframe that inherits it; see the notes there. */
export const PAGE_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self'; " +
  "connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const NO_CONTENT_POLICY = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

export interface OwnerOptions {
  auth: OwnerAuth
  limiter: LoginLimiter
  handlers: ApiHandlers
  events: EventHub
  files: ReadonlyMap<string, StaticFile>
  trustedProxies: BlockList | null
  /** The public address is https. */
  secure: boolean
}

export interface AppOptions {
  /** The only addresses this server answers to, such as https://mail.example.com. */
  origins: () => string[]
  /** More of them, for /mcp only: those that a connection from this address may use besides. For runs on the same computer. */
  localOrigins?: (remoteAddress: string) => string[]
  /** Checks the bearer token itself. */
  mcp: (request: Request) => Promise<Response>
  /** API, login and web client. The desktop app leaves this out and serves only /mcp. */
  owner?: OwnerOptions
}

type Env = { Bindings: HttpBindings; Variables: { origins: string[] } }

export const loopbackOrigins = (port: number): string[] =>
  ['127.0.0.1', 'localhost', '[::1]'].map((host) => new URL(`http://${host}:${port}`).origin)

const failure = (c: Context, status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 500, error: string): Response =>
  c.json({ ok: false, error } satisfies Result<never>, status)

/** The allowed addresses that go with the Host header. None = a foreign name was pointed at this server. */
function matching(origins: string[], host: string | undefined): string[] {
  return origins.filter((origin) => {
    const candidate = `${new URL(origin).protocol}//${host}`
    return host !== undefined && /^[\w.:[\]-]+$/.test(host) && URL.canParse(candidate) && new URL(candidate).origin === origin
  })
}

async function readBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get('content-length') ?? 0) > limit) return null
  if (!request.body) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length
    if (size > limit) return null
    chunks.push(chunk)
  }
  return new Uint8Array(Buffer.concat(chunks))
}

const TOO_LARGE = 'This request is too large.'

async function readJson(c: Context, limit: number): Promise<Record<string, unknown> | Response> {
  const body = await readBody(c.req.raw, limit)
  if (!body) return failure(c, 413, TOO_LARGE)
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(body))
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // Answered below.
  }
  return failure(c, 400, 'This request is not valid.')
}

/** Against requests from other websites. SameSite cookies stop most of them already. */
const sameOriginOnly: MiddlewareHandler<Env> = async (c, next) => {
  const site = c.req.header('sec-fetch-site')
  const origin = c.req.header('origin')
  const foreign = (site !== undefined && site !== 'same-origin') || (origin !== undefined && !c.var.origins.includes(origin))
  if (c.req.method === 'POST') {
    // Every browser names at least one of the two with a POST.
    if (foreign || (site === undefined && origin === undefined)) return failure(c, 403, 'This request is not allowed.')
    // A form on another website cannot send this type.
    if (!/^application\/json\s*(;|$)/i.test(c.req.header('content-type') ?? '')) {
      return failure(c, 415, 'This request is not valid.')
    }
  } else if (foreign) return failure(c, 403, 'This request is not allowed.')
  return next()
}

/** These wait for the user or a mail server. Proxies drop a connection that stays silent for long. */
const SLOW = new Set<ApiMethod>([
  'signInWithMicrosoft', 'confirmMicrosoftSignIn', 'signInAgain', 'addAccount', 'updatePassword', 'updateSending', 'createDraft'
])

/** Sends spaces, which JSON allows before a value, until the result is there. */
function slowJson(result: Promise<unknown>, intervalMs = 15_000): Response {
  const encoder = new TextEncoder()
  let timer: NodeJS.Timeout
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setInterval(() => controller.enqueue(encoder.encode(' ')), intervalMs)
      void result.then((value) => {
        clearInterval(timer)
        try {
          controller.enqueue(encoder.encode(JSON.stringify(value)))
          controller.close()
        } catch {
          // The browser is gone. The result shows up in the list of accounts.
        }
      })
    },
    cancel: () => clearInterval(timer)
  })
  return new Response(stream, { headers: { 'content-type': 'application/json', 'x-accel-buffering': 'no' } })
}

export function createApp({ origins, localOrigins, mcp, owner }: AppOptions): Hono<Env> {
  const app = new Hono<Env>()

  app.onError((error, c) => {
    // Only the type: a message could contain addresses or other mail data.
    console.error('Request failed:', error.name)
    return failure(c, 500, 'Something went wrong. Please try again.')
  })
  app.notFound((c) => failure(c, 404, 'There is nothing here.'))

  app.use(async (c, next) => {
    await next()
    const { headers } = c.res
    if (!headers.has('content-security-policy')) headers.set('content-security-policy', NO_CONTENT_POLICY)
    if (!headers.has('cache-control')) headers.set('cache-control', 'no-store')
    headers.set('x-content-type-options', 'nosniff')
    headers.set('referrer-policy', 'no-referrer')
    headers.set('x-frame-options', 'DENY')
    headers.set('cross-origin-opener-policy', 'same-origin')
    headers.set('cross-origin-resource-policy', 'same-origin')
    headers.set('permissions-policy', 'camera=(), geolocation=(), microphone=()')
    if (owner?.secure) headers.set('strict-transport-security', 'max-age=31536000')
  })

  // For container health checks, which do not know the public address. Says nothing but "running".
  if (owner) app.get('/healthz', (c) => c.text('ok'))

  app.use(async (c, next) => {
    const allowed = origins()
    if (localOrigins && c.req.path === '/mcp') {
      allowed.push(...localOrigins(plainAddress(c.env.incoming.socket.remoteAddress ?? '')))
    }
    const matched = matching(allowed, c.req.header('host'))
    if (matched.length === 0) {
      return failure(c, 403, 'Mamail does not answer to this address. Open the one set as MAMAIL_PUBLIC_URL.')
    }
    c.set('origins', matched)
    return next()
  })

  app.all('/mcp', async (c) => {
    const origin = c.req.header('origin')
    if (origin !== undefined && !c.var.origins.includes(origin)) return failure(c, 403, 'This request is not allowed.')
    const { method, headers, signal } = c.req.raw
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(c.req.raw, MAX_MCP_BODY)
    if (body === null) return failure(c, 413, TOO_LARGE)
    const answer = await mcp(new Request(c.req.url, { method, headers, signal, ...(body ? { body } : {}) }))
    return new Response(answer.body, answer)
  })

  if (owner) addOwnerRoutes(app, owner)
  return app
}

function addOwnerRoutes(app: Hono<Env>, owner: OwnerOptions): void {
  const { auth, limiter, handlers, events, files, trustedProxies, secure } = owner
  // Browsers accept the __Host- prefix only from https, for this exact host, and never from a subdomain.
  const cookie = secure ? '__Host-mamail' : 'mamail'
  const cookieOptions = { path: '/', httpOnly: true, sameSite: 'Strict', secure } as const

  const sessionOf = (c: Context): Session | null => auth.findSession(getCookie(c, cookie))
  const end = (session: Session | null): void => {
    if (!session) return
    auth.endSession(session.id)
    events.closeSession(session.id)
  }
  const begin = (c: Context): Response => {
    end(sessionOf(c))
    const { token, maxAge } = auth.createSession()
    setCookie(c, cookie, token, { ...cookieOptions, maxAge })
    return c.json({ ok: true, value: null })
  }
  const clientOf = (c: Context<Env>): string =>
    clientAddress(c.env.incoming.socket.remoteAddress, c.req.header('x-forwarded-for'), trustedProxies)
  const tooMany = (c: Context, seconds: number): Response => {
    c.header('retry-after', String(seconds))
    const minutes = Math.ceil(seconds / 60)
    return failure(c, 429, `Too many attempts. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`)
  }

  app.get('/api/session', (c) => c.json({ state: !auth.isSetUp ? 'setup' : sessionOf(c) ? 'ready' : 'login' }))

  app.use('/api/*', sameOriginOnly)

  app.post('/api/setup', async (c) => {
    const input = await readJson(c, MAX_LOGIN_BODY)
    if (input instanceof Response) return input
    const { setupCode, password } = input
    if (auth.isSetUp) return failure(c, 409, 'Mamail is already set up. Log in instead.')
    if (typeof setupCode !== 'string' || typeof password !== 'string') return failure(c, 400, 'This request is not valid.')
    if (password.length < MIN_PASSWORD) return failure(c, 400, `The password needs at least ${MIN_PASSWORD} characters.`)
    if (password.length > MAX_PASSWORD) return failure(c, 400, 'This password is too long.')
    const client = clientOf(c)
    const wait = limiter.take(client)
    if (wait > 0) return tooMany(c, wait)
    if (!auth.checkSetupCode(setupCode)) {
      return failure(c, 403, "This setup code is not right. Copy it again from the server's console.")
    }
    if (!(await auth.setPassword(password))) return failure(c, 409, 'Mamail is already set up. Log in instead.')
    limiter.succeeded(client)
    return begin(c)
  })

  app.post('/api/login', async (c) => {
    const input = await readJson(c, MAX_LOGIN_BODY)
    if (input instanceof Response) return input
    const { password } = input
    if (typeof password !== 'string' || password.length > MAX_PASSWORD) return failure(c, 400, 'This request is not valid.')
    if (!auth.isSetUp) return failure(c, 409, 'Mamail is not set up yet.')
    const client = clientOf(c)
    const wait = limiter.take(client)
    if (wait > 0) return tooMany(c, wait)
    if (!(await auth.checkPassword(password))) return failure(c, 401, 'This password is not right.')
    limiter.succeeded(client)
    return begin(c)
  })

  app.post('/api/logout', (c) => {
    end(sessionOf(c))
    deleteCookie(c, cookie, cookieOptions)
    return c.json({ ok: true, value: null })
  })

  // Everything below needs a login.
  const signedOut = (c: Context): Response => failure(c, 401, 'You are logged out. Log in again.')

  app.get('/api/events', (c) => {
    const session = sessionOf(c)
    if (!session) return signedOut(c)
    return new Response(events.open(session.id), {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' }
    })
  })

  app.post('/api/:method', async (c) => {
    if (!sessionOf(c)) return signedOut(c)
    const method = API_METHODS.find((name) => name === c.req.param('method'))
    if (!method) return failure(c, 404, 'There is nothing here.')
    const input = await readJson(c, method === 'addDraftAttachment' ? MAX_ATTACHMENT_BODY : MAX_API_BODY)
    if (input instanceof Response) return input
    const result = dispatch(handlers, method, input.argument)
    return SLOW.has(method) ? slowJson(result) : c.json(await result)
  })

  app.get('*', (c) => {
    const file = files.get(c.req.path)
    if (!file) return c.notFound()
    return new Response(file.body, {
      headers: {
        'content-type': file.type,
        'content-length': String(file.body.length),
        'cache-control': file.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        'content-security-policy': PAGE_POLICY
      }
    })
  })
}
