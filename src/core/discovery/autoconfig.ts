import { isHostname } from '../hostname'
import type { DiscoveredSettings, ServerSettings } from '@shared/types'
import { decodeEntities } from '../sync/text'
import { presetForHost } from './presets'

const tag = (xml: string, name: string): string | null => {
  const found = new RegExp(`<${name}\\b[^>]*>([^<]{0,500})</${name}>`, 'i').exec(xml)
  return found ? decodeEntities(found[1]!).trim() : null
}

interface Server {
  settings: ServerSettings
  username: string
  passwordLogin: boolean
}

function servers(xml: string, element: string, type: string, domain: string): Server[] {
  const found: Server[] = []
  const blocks = new RegExp(`<${element}\\b([^>]{0,500})>([\\s\\S]*?)</${element}>`, 'gi')
  for (const [, attributes, content] of xml.matchAll(blocks)) {
    if (!new RegExp(`\\btype\\s*=\\s*["']${type}["']`, 'i').test(attributes!)) continue
    const host = (tag(content!, 'hostname') ?? '').replace(/%EMAILDOMAIN%/gi, domain).toLowerCase()
    const port = Number(tag(content!, 'port'))
    const socket = tag(content!, 'socketType')?.toUpperCase()
    // Unencrypted servers are never offered.
    if (socket !== 'SSL' && socket !== 'STARTTLS') continue
    if (!isHostname(host) || !Number.isInteger(port) || port < 1 || port > 65535) continue
    const methods = [...content!.matchAll(/<authentication\b[^>]*>([^<]{0,100})</gi)].map((entry) => entry[1]!.trim())
    found.push({
      settings: { host, port, secure: socket === 'SSL' },
      username: tag(content!, 'username') ?? '',
      passwordLogin: methods.length === 0 || methods.some((method) => /password|plain/i.test(method))
    })
  }
  // Implicit TLS first; the order of the document otherwise.
  return found.sort((a, b) => Number(b.settings.secure) - Number(a.settings.secure))
}

/** Reads the Thunderbird autoconfig format. Returns null when it has no usable IMAP server. */
export function parseAutoconfig(document: string, domain: string): DiscoveredSettings | null {
  const xml = document.replace(/<!--[\s\S]*?-->/g, '')
  if (!/<clientConfig\b/i.test(xml)) return null
  const incoming = servers(xml, 'incomingServer', 'imap', domain)
  const imap = incoming.find((server) => server.passwordLogin) ?? incoming[0]
  if (!imap) return null

  const preset = presetForHost(imap.settings.host)
  if (preset) return preset

  const smtp = servers(xml, 'outgoingServer', 'smtp', domain)[0]?.settings ?? null
  if (!imap.passwordLogin) {
    return {
      provider: 'generic',
      signIn: 'password',
      imap: imap.settings,
      smtp,
      supported: false,
      hint: 'This provider needs a browser sign-in, which Mamail does not support yet.',
      helpUrl: null
    }
  }
  return {
    provider: 'generic',
    signIn: 'password',
    imap: imap.settings,
    smtp,
    supported: true,
    hint: /%EMAILLOCALPART%/i.test(imap.username)
      ? 'The username for this provider is usually the part of your address before the @.'
      : null,
    helpUrl: null
  }
}
