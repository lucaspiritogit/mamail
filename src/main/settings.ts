import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isLoopbackHost } from '../server/config'

/** Where the mail lives: in this app's own profile, or on a Mamail server that the window only shows. */
export type Mode = { kind: 'local' } | { kind: 'server'; origin: string }

/** The origin of a Mamail server, or null. Only https, except on this computer. */
export function serverOrigin(value: string): string | null {
  const text = value.trim()
  const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`
  if (!URL.canParse(address)) return null
  const url = new URL(address)
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname)) ? url.origin : null
}

/** A missing or damaged file means this computer, as in every version before there was a choice. */
export function readMode(file: string): Mode {
  try {
    const { server } = JSON.parse(readFileSync(file, 'utf8')) as { server?: unknown }
    const origin = typeof server === 'string' ? serverOrigin(server) : null
    return origin ? { kind: 'server', origin } : { kind: 'local' }
  } catch {
    return { kind: 'local' }
  }
}

export function saveMode(file: string, mode: Mode): void {
  const temporary = `${file}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ server: mode.kind === 'server' ? mode.origin : null }, null, 2)}\n`)
  renameSync(temporary, file)
}
