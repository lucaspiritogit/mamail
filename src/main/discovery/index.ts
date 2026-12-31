import { resolveMx } from 'node:dns/promises'
import type { DiscoveredSettings } from '@shared/types'
import { isHostname, normalizeHostname } from '../hostname'
import { parseAutoconfig } from './autoconfig'
import { presetForDomain, presetForHost } from './presets'

export interface DiscoveryDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>
  resolveMx: (domain: string) => Promise<{ exchange: string; priority: number }[]>
  timeoutMs?: number
}

const DEFAULT_DEPS: DiscoveryDeps = { fetch: (url, init) => fetch(url, init), resolveMx }
const DEFAULT_TIMEOUT = 5000
const MAX_BYTES = 256 * 1024
const MAX_REDIRECTS = 3
const ISPDB = 'https://autoconfig.thunderbird.net/v1.1/'

const MANUAL: DiscoveredSettings = {
  provider: 'generic',
  signIn: 'password',
  imap: null,
  smtp: null,
  supported: true,
  hint: 'The server settings could not be found automatically. Enter them below; your email provider lists them in its help pages.',
  helpUrl: null
}

async function readLimited(response: Response): Promise<string | null> {
  if (!response.body) return null
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks).toString('utf8')
    size += value.length
    if (size > MAX_BYTES) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
}

/** Every failure means the same here: this source has nothing for us. */
async function download(url: string, deps: DiscoveryDeps): Promise<string | null> {
  const signal = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT)
  try {
    let target = url
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      const response = await deps.fetch(target, {
        signal,
        redirect: 'manual',
        credentials: 'omit',
        headers: { accept: 'text/xml, application/xml' }
      })
      if (response.status >= 300 && response.status < 400) {
        const next = new URL(response.headers.get('location') ?? '', target)
        await response.body?.cancel()
        if (next.protocol !== 'https:') return null
        target = next.href
        continue
      }
      if (!response.ok) {
        await response.body?.cancel()
        return null
      }
      return await readLimited(response)
    }
    return null
  } catch {
    return null
  }
}

async function autoconfig(url: string, domain: string, deps: DiscoveryDeps): Promise<DiscoveredSettings | null> {
  const document = await download(url, deps)
  return document ? parseAutoconfig(document, domain) : null
}

const ispdb = (name: string, domain: string, deps: DiscoveryDeps): Promise<DiscoveredSettings | null> =>
  autoconfig(ISPDB + encodeURIComponent(name), domain, deps)

async function mailExchangers(domain: string, deps: DiscoveryDeps): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('DNS timeout')), deps.timeoutMs ?? DEFAULT_TIMEOUT)
    })
    const records = await Promise.race([deps.resolveMx(domain), timeout])
    return records
      .sort((a, b) => a.priority - b.priority)
      .map(({ exchange }) => exchange.toLowerCase().replace(/\.$/, ''))
      .filter(isHostname)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

/** mx1.mail.example.co.uk could be listed as mail.example.co.uk, example.co.uk or co.uk. */
function parentDomains(host: string): string[] {
  const labels = host.split('.')
  return labels.slice(1, -1).map((_, index) => labels.slice(index + 1).join('.')).slice(-3)
}

/**
 * Finds the mail servers for an address. Only its domain ever leaves this function: the part
 * before the @ is dropped right here and not passed on.
 */
export async function discoverSettings(
  email: string,
  deps: DiscoveryDeps = DEFAULT_DEPS
): Promise<DiscoveredSettings> {
  const domain = normalizeHostname(email.slice(email.lastIndexOf('@') + 1).trim())
  if (!domain) return MANUAL

  const preset = presetForDomain(domain)
  if (preset) return preset

  // Asked at the same time to save waiting, but preferred in this order.
  const own = await Promise.all([
    autoconfig(`https://autoconfig.${domain}/mail/config-v1.1.xml`, domain, deps),
    autoconfig(`https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`, domain, deps)
  ])
  const found = own[0] ?? own[1] ?? (await ispdb(domain, domain, deps))
  if (found) return found

  const exchangers = await mailExchangers(domain, deps)
  for (const host of exchangers) {
    const hosted = presetForHost(host)
    if (hosted) return hosted
  }
  for (const parent of exchangers[0] ? parentDomains(exchangers[0]) : []) {
    const listed = await ispdb(parent, domain, deps)
    if (listed) return listed
  }
  return MANUAL
}
