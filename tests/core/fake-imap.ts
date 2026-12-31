import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'

export interface FakeMessage {
  uid: number
  subject: string
  from: string
  messageId: string | null
  date: Date
  flags: Set<string>
  body: string
  /** Full source; built from the fields above when missing. */
  raw?: string
  modseq: number
  gmailId?: string
}

export interface FakeMailbox {
  uidValidity: number
  uidNext: number
  attributes: string
  messages: FakeMessage[]
  vanished: { uid: number; modseq: number }[]
}

export type NewMessage = Partial<Omit<FakeMessage, 'uid' | 'modseq' | 'flags'>> & { flags?: string[] }

/** What the client may send. Anything else, such as STORE or SELECT, fails the read-only test. */
export const READ_ONLY_COMMANDS = new Set([
  'CAPABILITY',
  'ID',
  'LOGIN',
  'AUTHENTICATE',
  'NAMESPACE',
  'ENABLE',
  'LIST',
  'LSUB',
  'EXAMINE',
  'UID FETCH',
  'UID SEARCH',
  'NOOP',
  'LOGOUT'
])

const quote = (text: string | null): string => (text === null ? 'NIL' : `"${text.replace(/(["\\])/g, '\\$1')}"`)

const inSet = (set: string, uid: number, highest: number): boolean =>
  set.split(',').some((range) => {
    const [a, b = a] = range.split(':').map((part) => (part === '*' ? highest : Number(part)))
    return uid >= Math.min(a!, b!) && uid <= Math.max(a!, b!)
  })

/** A small IMAP server on a local socket, just complete enough for the real imapflow client. */
export class FakeImap {
  readonly mailboxes = new Map<string, FakeMailbox>()
  readonly commands: string[] = []
  capabilities: string[] = []
  password = 'secret'
  /** Behaves like Exchange Online: XOAUTH2 with these tokens, and none of the newer extensions. */
  accessTokens: Set<string> | null = null
  /** User names of successful and refused XOAUTH2 logins, in order. */
  readonly logins: { username: string; accepted: boolean }[] = []
  /** When set, only these user names may log in with a token. */
  usernames: string[] | null = null
  /** Accept connections but refuse this command with NO. */
  refuse: string | null = null
  private modseq = 1
  private readonly sockets = new Set<Socket>()
  private readonly server: Server

  constructor() {
    this.server = createServer((socket) => this.serve(socket))
    this.addMailbox('INBOX')
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    return (this.server.address() as AddressInfo).port
  }

  async close(): Promise<void> {
    this.dropConnections()
    await new Promise((resolve) => this.server.close(resolve))
  }

  dropConnections(): void {
    for (const socket of this.sockets) socket.destroy()
  }

  addMailbox(path: string, attributes = ''): FakeMailbox {
    const box: FakeMailbox = { uidValidity: 1, uidNext: 1, attributes, messages: [], vanished: [] }
    this.mailboxes.set(path, box)
    return box
  }

  add(path: string, message: NewMessage = {}): FakeMessage {
    const box = this.mailboxes.get(path)!
    const uid = box.uidNext++
    const added: FakeMessage = {
      subject: `Message ${uid}`,
      from: 'ann@example.org',
      messageId: `<${path}-${uid}@example.org>`,
      date: new Date(Date.UTC(2026, 0, 1) + uid * 60_000),
      body: `Hello number ${uid}`,
      ...message,
      uid,
      flags: new Set(message.flags),
      modseq: ++this.modseq
    }
    box.messages.push(added)
    return added
  }

  setFlags(path: string, uid: number, flags: string[]): void {
    const message = this.mailboxes.get(path)!.messages.find((entry) => entry.uid === uid)!
    message.flags = new Set(flags)
    message.modseq = ++this.modseq
  }

  expunge(path: string, uid: number): void {
    const box = this.mailboxes.get(path)!
    box.messages = box.messages.filter((entry) => entry.uid !== uid)
    box.vanished.push({ uid, modseq: ++this.modseq })
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => this.sockets.delete(socket))
    let box: FakeMailbox | undefined
    let pending = ''
    socket.write('* OK Fake ready\r\n')
    socket.on('data', (data) => {
      pending += data.toString('latin1')
      let end: number
      while ((end = pending.indexOf('\r\n')) >= 0) {
        const line = pending.slice(0, end)
        pending = pending.slice(end + 2)
        box = this.answer(socket, line, box)
      }
    })
  }

  private answer(socket: Socket, line: string, box: FakeMailbox | undefined): FakeMailbox | undefined {
    const [, tag, command, rest = ''] = /^(\S+) (UID \w+|\w+) ?(.*)$/i.exec(line) ?? []
    const name = (command ?? '').toUpperCase()
    this.commands.push(name === 'LOGIN' || name === 'AUTHENTICATE' ? name : `${name} ${rest}`.trim())
    const send = (text: string): void => void socket.write(`${text}\r\n`, 'latin1')
    const ok = (text = 'done'): void => send(`${tag} OK ${text}`)
    if (this.refuse === name) {
      send(`${tag} NO refused`)
      return box
    }

    switch (name) {
      case 'CAPABILITY':
        if (this.accessTokens) {
          send('* CAPABILITY IMAP4 IMAP4rev1 AUTH=XOAUTH2 SASL-IR UIDPLUS MOVE ID UNSELECT CHILDREN NAMESPACE LITERAL+')
          ok()
          return box
        }
        send(`* CAPABILITY IMAP4rev1 SPECIAL-USE ENABLE NAMESPACE ${this.capabilities.join(' ')}`.trim())
        ok()
        return box
      case 'LOGIN':
        if (rest.endsWith(`"${this.password}"`) || rest.endsWith(` ${this.password}`)) ok()
        else send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`)
        return box
      case 'AUTHENTICATE': {
        const [, username = '', token = ''] =
          /^user=(.*)\x01auth=Bearer (.*)\x01\x01$/.exec(Buffer.from(rest.split(' ')[1] ?? '', 'base64').toString()) ?? []
        const accepted =
          this.accessTokens?.has(token) === true && (this.usernames === null || this.usernames.includes(username))
        this.logins.push({ username, accepted })
        if (accepted) ok('AUTHENTICATE completed.')
        else send(`${tag} NO AUTHENTICATE failed.`)
        return box
      }
      case 'ENABLE':
        send(`* ENABLED ${rest.split(' ').filter((entry) => this.capabilities.includes(entry)).join(' ')}`)
        ok()
        return box
      case 'NAMESPACE':
        send('* NAMESPACE (("" "/")) NIL NIL')
        ok()
        return box
      case 'LIST':
      case 'LSUB':
        for (const [path, entry] of this.mailboxes) {
          if (!rest.endsWith('*') && !rest.endsWith('*"') && !rest.includes(path)) continue
          send(`* ${name} (${entry.attributes}) "/" ${quote(path)}`)
        }
        ok()
        return box
      case 'SELECT':
      case 'EXAMINE': {
        const path = /^"?([^"(]+?)"?(?: \(|$)/.exec(rest)?.[1] ?? ''
        const opened = this.mailboxes.get(path)
        if (!opened) {
          send(`${tag} NO no such mailbox`)
          return undefined
        }
        send('* FLAGS (\\Seen \\Flagged)')
        send(`* ${opened.messages.length} EXISTS`)
        send(`* OK [UIDVALIDITY ${opened.uidValidity}] ok`)
        send(`* OK [UIDNEXT ${opened.uidNext}] ok`)
        if (this.capabilities.includes('CONDSTORE')) send(`* OK [HIGHESTMODSEQ ${this.modseq}] ok`)
        ok(name === 'EXAMINE' ? '[READ-ONLY] done' : '[READ-WRITE] done')
        return opened
      }
      case 'UID SEARCH': {
        const set = /UID (\S+)/.exec(rest)?.[1] ?? '1:*'
        const highest = Math.max(0, ...box!.messages.map((entry) => entry.uid))
        const found = box!.messages.filter((entry) => inSet(set, entry.uid, highest)).map((entry) => entry.uid)
        send(`* SEARCH ${found.join(' ')}`.trim())
        ok()
        return box
      }
      case 'UID FETCH':
        this.fetch(send, rest, box!)
        ok()
        return box
      case 'ID':
        send('* ID NIL')
        ok()
        return box
      case 'NOOP':
        ok()
        return box
      case 'LOGOUT':
        send('* BYE bye')
        ok()
        socket.end()
        return undefined
      default:
        send(`${tag} BAD unknown command`)
        return box
    }
  }

  private fetch(send: (text: string) => void, rest: string, box: FakeMailbox): void {
    const set = rest.split(' ')[0]!
    const since = Number(/CHANGEDSINCE (\d+)/.exec(rest)?.[1] ?? 0)
    const highest = Math.max(0, ...box.messages.map((entry) => entry.uid))
    if (/VANISHED/.test(rest)) {
      const gone = box.vanished.filter((entry) => entry.modseq > since && inSet(set, entry.uid, highest))
      if (gone.length) send(`* VANISHED (EARLIER) ${gone.map((entry) => entry.uid).join(',')}`)
    }
    box.messages.forEach((message, index) => {
      if (!inSet(set, message.uid, highest) || message.modseq <= since) return
      const items = [`UID ${message.uid}`]
      const [user, host] = message.from.split('@') as [string, string]
      const raw =
        message.raw ??
        [
          `From: Ann <${message.from}>`,
          'To: me@example.org',
          `Subject: ${message.subject}`,
          `Date: ${message.date.toUTCString()}`,
          'Content-Type: text/plain; charset=utf-8',
          '',
          message.body
        ].join('\r\n')
      if (/BODY\[/.test(rest)) message.flags.add('\\Seen') // What a real server does without PEEK.
      if (/FLAGS/.test(rest)) items.push(`FLAGS (${[...message.flags].join(' ')})`)
      if (/INTERNALDATE/.test(rest)) {
        const [, day, month, year, time] = /(\d+) (\w+) (\d+) ([\d:]+)/.exec(message.date.toUTCString())!
        items.push(`INTERNALDATE "${day}-${month}-${year} ${time} +0000"`)
      }
      if (/RFC822\.SIZE/.test(rest)) items.push(`RFC822.SIZE ${raw.length}`)
      if (/ENVELOPE/.test(rest)) {
        const from = `(("Ann" NIL ${quote(user)} ${quote(host)}))`
        const to = '((NIL NIL "me" "example.org"))'
        items.push(
          `ENVELOPE (${quote(message.date.toUTCString())} ${quote(message.subject)} ${from} ${from} ${from} ${to} NIL NIL NIL ${quote(message.messageId)})`
        )
      }
      if (/BODYSTRUCTURE/.test(rest)) {
        items.push(
          `BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" ${message.body.length} 1 NIL NIL NIL NIL)`
        )
      }
      if (/MODSEQ/.test(rest)) items.push(`MODSEQ (${message.modseq})`)
      if (/X-GM-MSGID/.test(rest)) items.push(`X-GM-MSGID ${message.gmailId ?? message.uid}`)
      const part = /BODY(?:\.PEEK)?\[([\d.]*)\](?:<(\d+)\.(\d+)>)?/.exec(rest)
      if (part) {
        const [, section, start, length] = part
        const whole = section ? message.body : raw
        const data = start === undefined ? whole : whole.slice(Number(start), Number(start) + Number(length))
        items.push(`BODY[${section}]${start === undefined ? '' : `<${start}>`} {${data.length}}\r\n${data}`)
      }
      send(`* ${index + 1} FETCH (${items.join(' ')})`)
    })
  }
}
