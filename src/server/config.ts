import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { BlockList, isIP } from 'node:net'

export const DEFAULT_PORT = 8425

export interface ServerConfig {
  dataDir: string
  host: string
  port: number
  /** Origin the owner opens in the browser. Null = the loopback address and port. */
  publicUrl: URL | null
  /** Proxies whose X-Forwarded-For is believed. */
  trustedProxies: BlockList | null
  secretKey: string | null
  allowPrivateImap: boolean
  /** The owner chose to go without HTTPS on a network. */
  insecure: boolean
}

/** Its message is written for the person who starts the server and is safe to print. */
export class ConfigError extends Error {}

export const isLoopbackHost = (host: string): boolean =>
  host === 'localhost' || host === '::1' || host === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'))

function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name]?.trim().toLowerCase()
  if (!value || value === 'false' || value === '0') return false
  if (value === 'true' || value === '1') return true
  throw new ConfigError(`${name} must be true or false.`)
}

function publicUrl(value: string | undefined): URL | null {
  if (!value) return null
  const url = URL.canParse(value) ? new URL(value) : null
  if (!url || !['http:', 'https:'].includes(url.protocol)) {
    throw new ConfigError('MAMAIL_PUBLIC_URL must be a full address, such as https://mail.example.com.')
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new ConfigError('MAMAIL_PUBLIC_URL must not contain a path, a login or anything else after the host.')
  }
  return url
}

function proxies(value: string | undefined): BlockList | null {
  if (!value) return null
  const list = new BlockList()
  for (const entry of value.split(',').map((part) => part.trim()).filter(Boolean)) {
    const [address = '', prefix, ...rest] = entry.split('/')
    const family = isIP(address)
    const bits = prefix === undefined ? (family === 4 ? 32 : 128) : /^\d{1,3}$/.test(prefix) ? Number(prefix) : NaN
    // A prefix of 0 would believe everybody.
    if (!family || rest.length > 0 || !(bits >= 1 && bits <= (family === 4 ? 32 : 128))) {
      throw new ConfigError('MAMAIL_TRUSTED_PROXY must be a list of IP addresses or networks, such as 172.18.0.0/16.')
    }
    list.addSubnet(address, bits, family === 4 ? 'ipv4' : 'ipv6')
  }
  return list
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const host = env.MAMAIL_HOST?.trim() || '127.0.0.1'
  const portText = env.MAMAIL_PORT?.trim() || String(DEFAULT_PORT)
  const port = Number(portText)
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535) {
    throw new ConfigError('MAMAIL_PORT must be a number between 1 and 65535.')
  }
  const url = publicUrl(env.MAMAIL_PUBLIC_URL?.trim())
  const insecure = flag(env, 'MAMAIL_INSECURE_ALLOW_HTTP')
  const secure = url?.protocol === 'https:'

  if (!isLoopbackHost(host) && !url) {
    throw new ConfigError(
      `MAMAIL_HOST=${host} is reachable from other computers, so MAMAIL_PUBLIC_URL has to say which address is used to open Mamail.`
    )
  }
  if (!secure && !insecure && (!isLoopbackHost(host) || (url && !isLoopbackHost(url.hostname)))) {
    throw new ConfigError(
      'Without HTTPS, others on the network could read your password and mail. Put an HTTPS reverse proxy in front and set ' +
        'MAMAIL_PUBLIC_URL to its https:// address, or accept the risk with MAMAIL_INSECURE_ALLOW_HTTP=true. See docs/self-hosting.md.'
    )
  }
  return {
    dataDir: resolve(env.MAMAIL_DATA_DIR?.trim() || join(homedir(), '.mamail-server')),
    host,
    port,
    publicUrl: url,
    trustedProxies: proxies(env.MAMAIL_TRUSTED_PROXY?.trim()),
    secretKey: env.MAMAIL_SECRET_KEY?.trim() || null,
    allowPrivateImap: flag(env, 'MAMAIL_ALLOW_PRIVATE_IMAP'),
    insecure: insecure && !secure
  }
}
