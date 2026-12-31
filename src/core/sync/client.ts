import { ImapFlow, type ImapFlowOptions } from 'imapflow'
import type { ServerSettings } from '@shared/types'

export type ImapLogin = { server: ServerSettings; username: string } & (
  | { password: string }
  /** expiresAt in epoch milliseconds: Exchange ends the session when its token expires. */
  | { accessToken: string; expiresAt: number }
)

/**
 * The only part of imapflow that sync and reading may use. Everything that could change mail on the
 * server (append, store, move, delete, create...) is left out, so using it does not compile. The few
 * changes a user can ask for, and the copy of a sent mail, go through WritingImapClient in src/core/actions.
 */
export type ReadOnlyImapClient = Pick<
  ImapFlow,
  | 'connect'
  | 'logout'
  | 'close'
  | 'usable'
  | 'list'
  | 'search'
  | 'fetch'
  | 'fetchOne'
  | 'mailbox'
  | 'capabilities'
  | 'enabled'
  | 'on'
  | 'off'
> & {
  mailboxOpen(path: string, options: { readOnly: true }): ReturnType<ImapFlow['mailboxOpen']>
}

export type ImapClientFactory = (login: ImapLogin) => ReadOnlyImapClient

const MEGABYTE = 1024 * 1024

export function imapOptions(login: ImapLogin): ImapFlowOptions {
  const { server, username } = login
  return {
    host: server.host,
    port: server.port,
    secure: server.secure,
    // Without implicit TLS the upgrade is mandatory: connecting fails before the password or token is sent.
    ...(server.secure ? {} : { doSTARTTLS: true }),
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    ...('accessToken' in login
      ? // Closes the connection at a quiet moment before the server would, so that a new one takes over.
        {
          auth: { user: username, accessToken: login.accessToken },
          sessionExpires: login.expiresAt,
          sessionExpiryLead: Math.max(0, Math.min(5 * 60_000, (login.expiresAt - Date.now()) / 2))
        }
      : { auth: { user: username, pass: login.password } }),
    clientInfo: { name: 'Mamail', os: false },
    // The log would contain mail and account data.
    logger: false,
    emitLogs: false,
    disableAutoIdle: true,
    qresync: true,
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    // Longer than the poll interval: imapflow closes a connection that was quiet for this long.
    socketTimeout: 150_000,
    maxLineLength: 32 * MEGABYTE,
    maxLiteralSize: 64 * MEGABYTE,
    maxResponseSize: 100 * MEGABYTE
  }
}

/** An 'error' event without a listener would take the whole app down. */
export function guardErrors<T extends Pick<ImapFlow, 'on'>>(client: T): T {
  client.on('error', () => {
    // Whoever is using the client sees the failure as a rejected command or as `usable === false`.
  })
  return client
}

export const createImapClient: ImapClientFactory = (login) => guardErrors(new ImapFlow(imapOptions(login)))
