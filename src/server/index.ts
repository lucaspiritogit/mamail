import { existsSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { migrate } from '../core/db/migrations'
import { OwnerAuth } from './auth'
import { ConfigError, isLoopbackHost, loadConfig } from './config'
import { DATABASE_FILE, startServer } from './server'

const SHUTDOWN_TIMEOUT = 8000

/** Messages of unexpected errors can contain mail data, so only their type is printed. */
const describe = (error: unknown): string => {
  if (error instanceof ConfigError) return error.message
  const { name, code, syscall } = error as NodeJS.ErrnoException
  if (code === 'EADDRINUSE') return 'The port is already in use. Is Mamail already running? MAMAIL_PORT sets another one.'
  return [name, code, syscall].filter(Boolean).join(' ')
}

function resetPassword(): void {
  const file = join(loadConfig().dataDir, DATABASE_FILE)
  if (!existsSync(file)) throw new ConfigError(`There is no Mamail database in ${loadConfig().dataDir}.`)
  const db = new Database(file)
  migrate(db)
  new OwnerAuth(db).reset()
  db.close()
  console.log('The password was removed and every browser is logged out. Restart Mamail to get a new setup code.')
}

async function main(): Promise<void> {
  // Database, key and logs are for this user only.
  process.umask(0o077)
  // npm run dev:server runs this file inside Vite, with Vite's arguments and the web client from source.
  const dev = import.meta.env.DEV
  const command = dev ? undefined : process.argv[2]
  if (command === 'reset-password') return resetPassword()
  if (command !== undefined) throw new ConfigError(`Unknown command: ${command}. The only one is reset-password.`)

  const config = loadConfig()
  const warn = (text: string): void => console.warn(`Warning: ${text}`)
  const server = await startServer(config, { webDir: join(import.meta.dirname, dev ? '../renderer' : '../web'), warn })

  if (config.insecure && !(config.publicUrl && isLoopbackHost(config.publicUrl.hostname))) {
    warn('MAMAIL_INSECURE_ALLOW_HTTP is on. Others on the network can read your password and your mail.')
  }
  console.log(`Mamail is running at ${server.url}`)
  if (server.setupCode) {
    console.log(`\nOpen that address and enter this setup code to choose your password:\n\n    ${server.setupCode}\n`)
  }

  let stopping = false
  const stop = (): void => {
    if (stopping) return
    stopping = true
    setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT).unref()
    server.close().then(() => process.exit(0), () => process.exit(1))
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

process.on('uncaughtException', (error) => {
  console.error(`Mamail stopped: ${describe(error)}`)
  process.exit(1)
})
main().catch((error: unknown) => {
  console.error(`Mamail could not start: ${describe(error)}`)
  process.exit(1)
})
