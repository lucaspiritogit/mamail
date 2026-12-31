import type { DiscoveredSettings, ServerSettings } from '@shared/types'

const tls = (host: string, port: number): ServerSettings => ({ host, port, secure: true })
const startTls = (host: string, port: number): ServerSettings => ({ host, port, secure: false })

export type PresetId = 'gmail' | 'hostinger' | 'titan' | 'yahoo' | 'icloud' | 'outlook'

type Preset = Omit<DiscoveredSettings, 'signIn'> & Partial<Pick<DiscoveredSettings, 'signIn'>>

const PRESETS: Record<PresetId, Preset> = {
  gmail: {
    provider: 'gmail',
    imap: tls('imap.gmail.com', 993),
    smtp: tls('smtp.gmail.com', 465),
    supported: true,
    hint: 'Google needs an app password here, not your normal password. Create one in your Google account and paste it below.',
    helpUrl: 'https://support.google.com/accounts/answer/185833'
  },
  hostinger: {
    provider: 'hostinger',
    imap: tls('imap.hostinger.com', 993),
    smtp: tls('smtp.hostinger.com', 465),
    supported: true,
    hint: null,
    helpUrl: null
  },
  titan: {
    provider: 'titan',
    imap: tls('imap.titan.email', 993),
    smtp: tls('smtp.titan.email', 465),
    supported: true,
    hint: 'If the login is rejected, turn on access for other email apps in your Titan settings.',
    helpUrl: null
  },
  yahoo: {
    provider: 'yahoo',
    imap: tls('imap.mail.yahoo.com', 993),
    smtp: tls('smtp.mail.yahoo.com', 465),
    supported: true,
    hint: 'Yahoo needs an app password here, not your normal password. Create one in your Yahoo account security page and paste it below.',
    helpUrl: 'https://help.yahoo.com/kb/SLN15241.html'
  },
  icloud: {
    provider: 'icloud',
    imap: tls('imap.mail.me.com', 993),
    smtp: startTls('smtp.mail.me.com', 587),
    supported: true,
    hint: 'Apple needs an app password (app-specific password) here, not your normal password. Create one in your Apple account and paste it below.',
    helpUrl: 'https://support.apple.com/en-us/102654'
  },
  outlook: {
    provider: 'outlook',
    signIn: 'microsoft',
    // Fixed in oauth/config.ts: a Microsoft token must never go anywhere else.
    imap: null,
    smtp: null,
    supported: true,
    hint: null,
    helpUrl: null
  }
}

const DOMAINS: [RegExp, PresetId][] = [
  [/^(gmail|googlemail)\.com$/, 'gmail'],
  // yahoo.co.jp is a separate company with its own servers.
  [/^(yahoo\.(?!co\.jp$)(com|[a-z]{2}|(co|com)\.[a-z]{2})|(ymail|rocketmail|myyahoo)\.com)$/, 'yahoo'],
  [/^(icloud|me|mac)\.com$/, 'icloud'],
  [/^((outlook|hotmail|live)\.(com|[a-z]{2}|(co|com)\.[a-z]{2})|(msn|passport)\.com)$/, 'outlook'],
  [/^titan\.email$/, 'titan'],
  [/^hostinger\.com$/, 'hostinger']
]

/** Matches both the mail exchangers of a domain and the server names found by autoconfig. */
const HOSTS: [RegExp, PresetId][] = [
  [/(^|\.)(google|googlemail|gmail)\.com$/, 'gmail'],
  [/(^|\.)hostinger\.com$/, 'hostinger'],
  [/(^|\.)titan\.email$/, 'titan'],
  [/(^|\.)(yahoodns\.net|mail\.yahoo\.com)$/, 'yahoo'],
  [/(^|\.)(mail\.icloud\.com|mail\.me\.com)$/, 'icloud'],
  [/(^|\.)(outlook\.com|office365\.com|mx\.microsoft|hotmail\.com)$/, 'outlook']
]

const match = (table: [RegExp, PresetId][], name: string): DiscoveredSettings | null => {
  const id = table.find(([pattern]) => pattern.test(name))?.[1]
  return id ? { signIn: 'password', ...PRESETS[id] } : null
}

export const presetForDomain = (domain: string): DiscoveredSettings | null => match(DOMAINS, domain)
export const presetForHost = (host: string): DiscoveredSettings | null => match(HOSTS, host.toLowerCase())
