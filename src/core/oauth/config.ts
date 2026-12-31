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
 * - Delegated permissions: IMAP.AccessAsUser.All, offline_access, openid, email, profile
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
  imap: ServerSettings
}

export const MICROSOFT_ENDPOINTS: MicrosoftEndpoints = {
  authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  imap: { host: 'outlook.office365.com', port: 993, secure: true }
}

export const microsoftIssuer = (tenant: string): string => `https://login.microsoftonline.com/${tenant}/v2.0`

/** Reading only. Sending would need https://outlook.office.com/SMTP.Send and a new consent. */
export const MICROSOFT_SCOPES = 'https://outlook.office.com/IMAP.AccessAsUser.All offline_access openid email profile'

export interface MicrosoftConfig {
  /** Empty when Microsoft sign-in is not set up. */
  clientId: string
  openBrowser: (url: string) => Promise<void>
  /** Replaced in tests only. Deliberately not derived from the environment, user input or stored settings. */
  endpoints: MicrosoftEndpoints
  /** How long the user has to finish in the browser. */
  timeoutMs: number
}

export const SIGN_IN_TIMEOUT = 5 * 60_000
