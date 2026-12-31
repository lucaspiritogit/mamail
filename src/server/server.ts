import { resolveMx } from 'node:dns/promises'
import { mkdirSync } from 'node:fs'
import { isIPv6 } from 'node:net'
import { join } from 'node:path'
import { AgentService } from '../core/agent/service'
import { MailEngine, type EngineOptions } from '../core/engine'
import { createHandlers } from '../core/handlers'
import { microsoftClientId } from '../core/oauth/config'
import { UserError } from '../core/user-error'
import { createMcpHandler } from '../mcp/handler'
import { createApp, loopbackOrigins } from './app'
import { OwnerAuth } from './auth'
import { isLoopbackHost, type ServerConfig } from './config'
import { EventHub } from './events'
import { listen } from './listen'
import { createPublicFetch, createPublicImapClient, createPublicSmtpClient } from './network'
import { LoginLimiter } from './rate-limit'
import { createSecretBox, loadSecretKey } from './secret-box'
import { loadStaticFiles } from './static'

export const DATABASE_FILE = 'mamail.db'

export interface StartOptions {
  /** The built web client. */
  webDir: string
  warn: (text: string) => void
  /** Replaced in tests only. */
  engine?: Partial<EngineOptions>
}

export interface RunningServer {
  port: number
  /** Where the owner opens Mamail. */
  url: string
  /** Null once a password is set. */
  setupCode: string | null
  close: () => Promise<void>
}

export async function startServer(config: ServerConfig, { webDir, warn, engine: overrides }: StartOptions): Promise<RunningServer> {
  const files = loadStaticFiles(webDir)
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 })
  const secretBox = createSecretBox(loadSecretKey(config.dataDir, config.secretKey, warn))

  let events: EventHub | null = null
  let port = config.port
  const origins = (): string[] => (config.publicUrl ? [config.publicUrl.origin] : loopbackOrigins(port))

  const localOrigin = (): string => {
    const everywhere = ['0.0.0.0', '::', 'localhost'].includes(config.host)
    const host = everywhere ? '127.0.0.1' : isIPv6(config.host) ? `[${config.host}]` : config.host
    return new URL(`http://${host}:${port}`).origin
  }

  const engine = new MailEngine({
    databaseFile: join(config.dataDir, DATABASE_FILE),
    secretBox,
    onEvent: (event) => events?.emit(event),
    discovery: { fetch: createPublicFetch(), resolveMx },
    ...(config.allowPrivateImap ? {} : { createClient: createPublicImapClient(), createSmtp: createPublicSmtpClient() }),
    ...overrides,
    microsoft: {
      clientId: microsoftClientId(),
      onDeviceCode: (code) => events?.emit({ type: 'microsoft-code', ...code }),
      ...overrides?.microsoft
    }
  })
  const agents = new AgentService({
    engine,
    onEvent: (event) => events?.emit(event),
    mcpUrl: () => `${origins()[0]}/mcp`,
    // Claude Code runs start next to this server, where the public address may not work.
    runMcpUrl: () => `${localOrigin()}/mcp`
  })
  const stop = async (): Promise<void> => {
    events?.close()
    await agents.stop().catch(() => undefined)
    await engine.stop()
  }

  try {
    const auth = new OwnerAuth(engine.database)
    events = new EventHub((session) => auth.isActive(session))
    const app = createApp({
      origins,
      // A connection from its own address is a program on this computer, too.
      localOrigins: (remote) =>
        isLoopbackHost(remote) || remote === config.host ? [...loopbackOrigins(port), localOrigin()] : [],
      mcp: createMcpHandler({ engine, agents }),
      owner: {
        auth,
        limiter: new LoginLimiter(),
        handlers: createHandlers({
          engine,
          agents,
          openExternal: () => Promise.reject(new UserError('A Mamail server cannot open links. Open them in your browser.'))
        }),
        events,
        files,
        trustedProxies: config.trustedProxies,
        secure: config.publicUrl?.protocol === 'https:'
      }
    })
    const http = await listen(app, config.host, [config.port])
    port = http.port
    // After listening, so that a second start by mistake fails before it touches any mail account.
    engine.start()
    return {
      port,
      url: origins()[0]!,
      setupCode: auth.setupCode(),
      close: async () => {
        // Open event streams would keep the HTTP server from closing.
        const closing = http.close()
        await stop()
        await closing
      }
    }
  } catch (error) {
    await stop()
    throw error
  }
}
