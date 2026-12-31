import { Readable } from 'node:stream'
import SMTPConnection, {
  type SMTPConnectionAuth,
  type SMTPConnectionCustomAuthHandler,
  type SMTPConnectionEnvelope,
  type SMTPConnectionOptions
} from 'nodemailer/lib/smtp-connection'
import XOAuth2 from 'nodemailer/lib/xoauth2'
import type { ServerSettings } from '@shared/types'

export type SmtpLogin = {
  server: ServerSettings
  username: string
  /** An address of the server that was already checked. The name still has to match the certificate. */
  address?: string
} & ({ password: string } | { accessToken: string })

export interface Envelope {
  from: string
  /** Everybody who gets the mail, including Bcc. */
  to: string[]
}

export interface SmtpReceipt {
  /** Microsoft and a few others replace the Message-ID, and say so. */
  serverMessageId: string | null
}

export interface SmtpClient {
  /** Only logs in. */
  verify(): Promise<void>
  /**
   * Resolves when the server has accepted the mail for every recipient. Rejects with UnconfirmedError when
   * nobody can know; after any other error the mail was not sent.
   */
  send(envelope: Envelope, message: Buffer): Promise<SmtpReceipt>
  /** Gives up. A running send still settles, in the way described above. */
  close(): void
}

/** Creates a client for one connection. */
export type SmtpClientFactory = (login: SmtpLogin) => Promise<SmtpClient>

/** The connection ended after the message began and before the server said yes or no. */
export class UnconfirmedError extends Error {}

export interface RefusedRecipient {
  address: string
  /** The numbers of the answer only, such as 550. */
  code: number | undefined
}

/** Some recipients were refused, so nobody got the mail. */
export class RecipientsRefusedError extends Error {
  constructor(readonly refused: RefusedRecipient[]) {
    super('Recipients refused')
  }
}

const VERIFY_TIMEOUT = 45_000
/** For everything before the message itself. */
const SETUP_TIMEOUT = 120_000
const CHUNK = 64 * 1024

export function smtpOptions({ server, address }: Pick<SmtpLogin, 'server' | 'address'>): SMTPConnectionOptions {
  return {
    host: address ?? server.host,
    port: server.port,
    secure: server.secure,
    servername: address ? server.host : undefined,
    // Without implicit TLS the upgrade is mandatory: connecting fails before the password or token is sent.
    requireTLS: !server.secure,
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    // Otherwise the name of this computer would end up in the headers of every mail.
    name: '[127.0.0.1]',
    // The log would contain mail and account data.
    logger: false,
    dnsTimeout: 15_000,
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    // Servers check a large mail for a while before they answer. Giving up early leaves an open question.
    socketTimeout: 5 * 60_000,
    socketCloseTimeout: 0
  }
}

/** Unlike the built-in login with a token, this keeps the reason that the server gives for a refusal. */
const tokenLogin =
  (token: string): SMTPConnectionCustomAuthHandler =>
  async ({ sendCommand }) => {
    let answer = await sendCommand(`AUTH XOAUTH2 ${token}`)
    // Details come as a challenge first. The refusal itself follows after an empty line.
    if (answer.status === 334) answer = await sendCommand('')
    if (answer.status < 200 || answer.status > 299) throw new Error('Login refused')
  }

const timedOut = (): Error => Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })
const closed = (): Error => Object.assign(new Error('Connection closed'), { code: 'ECONNECTION' })

/** The server read the whole message and then said no. */
const isRefusedMessage = (error: unknown): boolean => {
  const { code, command, responseCode = 0 } = (error ?? {}) as { code?: string; command?: string; responseCode?: number }
  return code === 'EMESSAGE' && command === 'DATA' && responseCode >= 400
}

type Done<T> = (error: unknown, value?: T) => void

export class SmtpSender implements SmtpClient {
  private readonly connection: SMTPConnection
  private readonly auth: SMTPConnectionAuth
  /** From here on a lost connection leaves it open whether the mail was sent. */
  private contentStarted = false
  private setupTimer: NodeJS.Timeout | undefined

  constructor(login: SmtpLogin, options: SMTPConnectionOptions = smtpOptions(login)) {
    if ('accessToken' in login) {
      const oauth2 = new XOAuth2({ user: login.username, accessToken: login.accessToken })
      this.auth = { user: login.username, method: 'XOAUTH2', oauth2 }
      options = { ...options, customAuth: { XOAUTH2: tokenLogin(oauth2.buildXOAuth2Token(login.accessToken)) } }
    } else {
      this.auth = { user: login.username, pass: login.password }
    }
    this.connection = new SMTPConnection(options)
  }

  verify(): Promise<void> {
    return this.session<void>(VERIFY_TIMEOUT, (done) => done(null))
  }

  send({ from, to }: Envelope, message: Buffer): Promise<SmtpReceipt> {
    return this.session<SmtpReceipt>(SETUP_TIMEOUT, (done) => {
      // nodemailer notes in this object who was refused.
      const envelope = { from, to: [...to], size: message.length } as SMTPConnectionEnvelope
      let at = 0
      const content = new Readable({
        // Called for the first time when the server is ready for the message.
        read: () => {
          if (!this.contentStarted) {
            // nodemailer would go on with the others. A connection that ends here sends nothing to anybody.
            if (envelope.rejected.length > 0) {
              const refused = envelope.rejectedErrors.map(({ recipient = '', responseCode }) => ({
                address: recipient, code: responseCode
              }))
              return done(new RecipientsRefusedError(refused))
            }
            this.contentStarted = true
            clearTimeout(this.setupTimer)
          }
          content.push(at < message.length ? message.subarray(at, (at += CHUNK)) : null)
        }
      })
      this.connection.send(envelope, content, (error, info) =>
        error ? done(refusedRecipients(error) ?? error) : done(null, { serverMessageId: info.serverMessageId ?? null })
      )
    })
  }

  close(): void {
    this.connection.close()
  }

  private session<T>(timeoutMs: number, work: (done: Done<T>) => void): Promise<T> {
    const { connection } = this
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const done: Done<T> = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(this.setupTimer)
        if (error) {
          connection.close()
          reject(this.contentStarted && !isRefusedMessage(error) ? new UnconfirmedError() : error)
        } else {
          resolve(value as T)
          connection.quit()
          setTimeout(() => connection.close(), 2000).unref()
        }
      }
      this.setupTimer = setTimeout(() => done(timedOut()), timeoutMs)
      connection.on('error', done)
      // Also when it is closed from here. What the server said last comes right after this event.
      connection.once('end', () => queueMicrotask(() => done(closed())))
      connection.connect((error) => {
        if (error) return done(error)
        connection.login(this.auth, (refused) => (refused ? done(refused) : settled || work(done)))
      })
    })
  }
}

/** When every recipient is refused, nodemailer reports that itself. */
function refusedRecipients(error: Error & { rejectedErrors?: { recipient?: string | undefined; responseCode?: number | undefined }[] | undefined }): Error | null {
  if (!error.rejectedErrors?.length) return null
  return new RecipientsRefusedError(
    error.rejectedErrors.map(({ recipient = '', responseCode }) => ({ address: recipient, code: responseCode }))
  )
}

export const createSmtpClient: SmtpClientFactory = async (login) => new SmtpSender(login)
