import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { createSecureContext, TLSSocket } from 'node:tls'
import { smtpOptions, SmtpSender, type SmtpClientFactory } from '../../src/core/sending/smtp'

/** Made for these tests, valid until 2120 for 127.0.0.1 and smtp.example.org, and trusted by nothing else. */
const CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBpzCCAUygAwIBAgIUCuiOY+24hNzdXpTiiyPGYU9cvFMwCgYIKoZIzj0EAwIw
FjEUMBIGA1UEAwwLTWFtYWlsIHRlc3QwIBcNMjAwMTAxMDAwMDAwWhgPMjEyMDAx
MDEwMDAwMDBaMBYxFDASBgNVBAMMC01hbWFpbCB0ZXN0MFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAEeyJroHmsFj/Jnix1hTuqKqwRpygzR44vP33Evi1m040rG2Jw
Enm/lN2Sz9tFN0w8/x2a9bnlgEfUXgJS6P1YU6N2MHQwHQYDVR0OBBYEFGpJHbmp
9NRpRMyx0VZb+iVwOe9HMB8GA1UdIwQYMBaAFGpJHbmp9NRpRMyx0VZb+iVwOe9H
MA8GA1UdEwEB/wQFMAMBAf8wIQYDVR0RBBowGIcEfwAAAYIQc210cC5leGFtcGxl
Lm9yZzAKBggqhkjOPQQDAgNJADBGAiEA39HONi+163iFP5Ep5t39NrZqgMHkxwTF
BrDXZAxqq0UCIQDaUF31kvOjAinZygtzPKeuZyY7jaYdI5KphGhKCMeJXg==
-----END CERTIFICATE-----`
const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgHh7xJLaJ19oCfwds
GfMWDKLFVmeCy7dUzKGqvIsuN5OhRANCAAR7ImugeawWP8meLHWFO6oqrBGnKDNH
ji8/fcS+LWbTjSsbYnASeb+U3ZLP20U3TDz/HZr1ueWAR9ReAlLo/VhT
-----END PRIVATE KEY-----`

/** The real client. The only difference is that it trusts the certificate above. */
export const testSmtp: SmtpClientFactory = async (login) => {
  const options = smtpOptions(login)
  return new SmtpSender(login, { ...options, tls: { ...options.tls, ca: CERTIFICATE } })
}

export interface ReceivedMail {
  from: string
  to: string[]
  raw: string
  /** Of the login. */
  user: string
}

/** Where the server drops the connection: instead of its answer to a command, in the middle of the message, or after all of it. */
type Cut = 'EHLO' | 'AUTH' | 'MAIL' | 'RCPT' | 'DATA' | 'content' | 'end'

/** A small SMTP server on a local socket, with STARTTLS or implicit TLS. */
export class FakeSmtp {
  readonly mails: ReceivedMail[] = []
  /** Without credentials. */
  readonly commands: string[] = []
  /** What came over the connection before it was encrypted. */
  plaintext = ''
  password = 'secret'
  /** When set, only XOAUTH2 with one of these works. */
  accessTokens: Set<string> | null = null
  extensions = ['PIPELINING', '8BITMIME', 'SIZE 35882577']
  offerTls = true
  /** Answers instead of the normal ones, by command, by recipient, or 'end' for the complete message. */
  readonly refuse = new Map<string, string>()
  cut: Cut | null = null
  /** Holds back the answer to a complete message. */
  hold: Promise<void> | null = null
  accepted = '250 2.0.0 Queued'
  /** Bytes of messages that arrived, complete or not. */
  contentBytes = 0
  /** Complete messages, answered or not. */
  completed = 0
  private readonly context = createSecureContext({ cert: CERTIFICATE, key: KEY })
  private readonly sockets = new Set<Socket>()
  private readonly server: Server

  constructor(private readonly secure = false) {
    this.server = createServer((socket) => {
      this.sockets.add(socket)
      socket.on('error', () => {})
      socket.on('close', () => this.sockets.delete(socket))
      if (secure) this.serve(this.encrypt(socket), true)
      else this.serve(socket, false)
    })
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    return this.port
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port
  }

  get settings(): { host: string; port: number; secure: boolean } {
    return { host: '127.0.0.1', port: this.port, secure: this.secure }
  }

  dropConnections(): void {
    for (const socket of this.sockets) socket.destroy()
  }

  async close(): Promise<void> {
    this.dropConnections()
    await new Promise((resolve) => this.server.close(resolve))
  }

  private encrypt(socket: Socket): Socket {
    const encrypted = new TLSSocket(socket, { isServer: true, secureContext: this.context })
    encrypted.on('error', () => {})
    return encrypted
  }

  private serve(socket: Socket, encrypted: boolean, greet = true): void {
    const send = (text: string): void => void socket.write(`${text}\r\n`)
    let pending = ''
    let user = ''
    let from = ''
    let to: string[] = []
    let inContent = false
    let challenged = false

    const content = (): void => {
      if (this.cut === 'content' && pending) return void socket.destroy()
      const end = pending.startsWith('.\r\n') ? 0 : pending.indexOf('\r\n.\r\n')
      if (end < 0) return
      const raw = pending.slice(0, end + 2).replace(/^\.\./gm, '.')
      pending = pending.slice(end + 5)
      inContent = false
      this.completed++
      const refused = this.refuse.get('end')
      if (!refused) this.mails.push({ from, to, raw, user })
      if (this.cut === 'end') return void socket.destroy()
      const answer = (): void => send(refused ?? this.accepted)
      if (this.hold) void this.hold.then(answer)
      else answer()
    }

    const login = (accepted: boolean): void => send(accepted ? '235 2.7.0 Welcome' : '535 5.7.8 Bad credentials')

    const command = (line: string): void => {
      if (challenged) {
        challenged = false
        return send(this.refuse.get('AUTH') ?? '535 5.7.3 Authentication unsuccessful')
      }
      const name = line.split(' ')[0]!.toUpperCase()
      this.commands.push(name === 'AUTH' ? line.split(' ').slice(0, 2).join(' ') : line)
      if (this.cut === name) return void socket.destroy()
      const address = /<([^>]*)>/.exec(line)?.[1] ?? ''
      const refused = this.refuse.get(name) ?? (name === 'RCPT' ? this.refuse.get(address) : undefined)
      if (refused && !(name === 'AUTH' && this.accessTokens)) return send(refused)
      switch (name) {
        case 'EHLO': {
          const lines = ['fake', ...(encrypted ? [`AUTH ${this.accessTokens ? 'XOAUTH2' : 'PLAIN'}`] : this.offerTls ? ['STARTTLS'] : []), ...this.extensions]
          lines.forEach((entry, index) => send(`250${index < lines.length - 1 ? '-' : ' '}${entry}`))
          return
        }
        case 'STARTTLS':
          if (!this.offerTls) return send('502 5.5.1 Not implemented')
          send('220 Go ahead')
          socket.removeAllListeners('data')
          return this.serve(this.encrypt(socket), true, false)
        case 'AUTH': {
          const [, method, data = ''] = line.split(' ')
          const decoded = Buffer.from(data, 'base64').toString()
          if (method === 'XOAUTH2') {
            const [, name = '', token = ''] = /^user=(.*)\x01auth=Bearer (.*)\x01\x01$/.exec(decoded) ?? []
            user = name
            if (this.accessTokens?.has(token) && !refused) return login(true)
            challenged = true
            return send(`334 ${Buffer.from('{"status":"400"}').toString('base64')}`)
          }
          const [, name = '', password] = decoded.split('\0')
          user = name
          return login(encrypted && password === this.password)
        }
        case 'MAIL':
          from = address
          to = []
          return send('250 2.1.0 OK')
        case 'RCPT':
          to.push(address)
          return send('250 2.1.5 OK')
        case 'DATA':
          if (to.length === 0) return send('554 5.5.1 No valid recipients')
          inContent = true
          return send('354 Go ahead')
        case 'QUIT':
          send('221 Bye')
          return void socket.end()
        default:
          return send('250 OK')
      }
    }

    socket.on('data', (data: Buffer) => {
      if (!encrypted) this.plaintext += data.toString('latin1')
      if (inContent) this.contentBytes += data.length
      pending += data.toString('latin1')
      while (pending && !socket.destroyed) {
        if (inContent) {
          content()
          if (inContent) return
          continue
        }
        const end = pending.indexOf('\r\n')
        if (end < 0) return
        const line = pending.slice(0, end)
        pending = pending.slice(end + 2)
        command(line)
      }
    })
    if (greet) send('220 fake ESMTP')
  }
}
