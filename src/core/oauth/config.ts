/// <reference types="electron-vite/node" />
import type { ServerSettings } from '@shared/types'

/**
 * Application (client) ID of the Microsoft Entra app registration. It is not a secret: a desktop app
 * is a public client and has none. Each build brings its own, from MAIN_VITE_MS_CLIENT_ID in .env (see
 * .env.example). If this is empty, the app says that Microsoft sign-in is not set up.
 *
 * The registration needs:
 * - Supported accounts: any organizational directory and personal Microsoft accounts
 * - Platform "Mobile and desktop applications" with the redirect URI http://localhost
 * - Delegated permissions: IMAP.AccessAsUser.All, SMTP.Send, offline_access, openid, email, profile
 * - For a Mamail server also "Allow public client flows", which the sign-in with a code needs
 */
const MICROSOFT_CLIENT_ID: string = import.meta.env.MAIN_VITE_MS_CLIENT_ID ?? ''

const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** MAMAIL_MS_CLIENT_ID replaces the ID above during development. The addresses below have no override. */
export function microsoftClientId(env: NodeJS.ProcessEnv = process.env, builtIn = MICROSOFT_CLIENT_ID): string {
  const id = env.MAMAIL_MS_CLIENT_ID?.trim() || builtIn
  return GUID.test(id) ? id : ''
}

export interface MicrosoftEndpoints {
  authorize: string
  token: string
  deviceCode: string
  imap: ServerSettings
  /** For Outlook.com and other personal accounts. */
  smtpPersonal: ServerSettings
  /** For work and school accounts. */
  smtpWork: ServerSettings
}

export const MICROSOFT_ENDPOINTS: MicrosoftEndpoints = {
  authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  deviceCode: 'https://login.microsoftonline.com/common/oauth2/v2.0/devicecode',
  imap: { host: 'outlook.office365.com', port: 993, secure: true },
  smtpPersonal: { host: 'smtp-mail.outlook.com', port: 587, secure: false },
  smtpWork: { host: 'smtp.office365.com', port: 587, secure: false }
}

/** The tenant that all personal Microsoft accounts are in. */
const PERSONAL_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad'

/** The ID of an account starts with its tenant, see Identity. */
export const isPersonal = (microsoftId: string | null): boolean => microsoftId?.startsWith(`${PERSONAL_TENANT}:`) ?? false

export const microsoftIssuer = (tenant: string): string => `https://login.microsoftonline.com/${tenant}/v2.0`

const IMAP = 'https://outlook.office.com/IMAP.AccessAsUser.All'
const SMTP = 'https://outlook.office.com/SMTP.Send'
const IDENTITY = 'offline_access openid email profile'

/** What a new sign-in asks for. Both mail permissions belong to the same service. */
export const SIGN_IN_SCOPES = `${IMAP} ${SMTP} ${IDENTITY}`

export type TokenUse = 'imap' | 'smtp'

/**
 * What a refresh asks for. Never both at once: accounts from before Mamail could send have allowed only
 * IMAP, and asking them for more would end their reading as well.
 */
export const REFRESH_SCOPES: Record<TokenUse, string> = {
  imap: `${IMAP} ${IDENTITY}`,
  smtp: `${SMTP} offline_access`
}

export interface DeviceCode {
  userCode: string
  verificationUrl: string
}

export interface MicrosoftConfig {
  /** Empty when Microsoft sign-in is not set up. */
  clientId: string
  openBrowser: (url: string) => Promise<void>
  /**
   * Set on a server only: the redirect to localhost cannot reach it from another computer, so the user
   * types this code on Microsoft's page instead. openBrowser and timeoutMs are not used then.
   */
  onDeviceCode?: (code: DeviceCode) => void
  /** Replaced in tests only. Deliberately not derived from the environment, user input or stored settings. */
  endpoints: MicrosoftEndpoints
  /** How long the user has to finish in the browser. */
  timeoutMs: number
}

export const SIGN_IN_TIMEOUT = 5 * 60_000
