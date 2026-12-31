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

/** What an action may send on top of that. */
export const WRITING_COMMANDS = new Set([...READ_ONLY_COMMANDS, 'SELECT', 'UID STORE', 'UID MOVE'])

interface Append {
  tag: string
  path: string
  flags: string[]
  size: number
  cut: 'before' | 'after' | null
}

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
  /** Refuse this command for one mailbox only: the open one, or the one being opened. */
  refuseIn: { command: string; path: string } | null = null
  /** Cut the connection at this command, once: before doing it, or after doing it but before the answer. */
  cut: { command: string; when: 'before' | 'after' } | null = null
  /** Never answer this command. */
  ignore: string | null = null
  /** How UID MOVE reports the new UIDs. */
  copyUid: 'tagged' | 'untagged' | 'none' = 'tagged'
  /** UID MOVE does the first message only and then answers NO. */
  partialMove = false
  /** Gmail forgets the labels of a message in the trash. */
  forgetLabels = false
  /** Paths that SELECT opens read-only. */
  readonly locked = new Set<string>()
  private readonly appending = new WeakMap<Socket, Append>()
  private readonly labels = new Map<string, string[]>()
  private readonly readOnly = new WeakSet<Socket>()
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

  private get isGmail(): boolean {
    return this.capabilities.includes('X-GM-EXT-1')
  }

  private pathOf(attribute: string): string | undefined {
    return [...this.mailboxes].find(([, box]) => box.attributes.includes(attribute))?.[0]
  }

  /** Returns the UID in the target. On Gmail a folder is a label, All Mail has everything, and trash is exclusive. */
  private moveOne(source: string, uid: number, target: string): number {
    const message = this.mailboxes.get(source)!.messages.find((entry) => entry.uid === uid)!
    const put = (path: string): number => {
      const { uid: _uid, modseq: _modseq, flags, ...rest } = message
      const there = this.isGmail && this.mailboxes.get(path)!.messages.find((entry) => entry.gmailId === message.gmailId)
      return there ? there.uid : this.add(path, { ...rest, flags: [...flags] }).uid
    }
    if (!this.isGmail) {
      this.expunge(source, uid)
      return put(target)
    }
    const all = this.pathOf('\\All')!
    const trash = this.pathOf('\\Trash')
    if (target === trash) {
      const places = [...this.mailboxes].flatMap(([path, box]) =>
        box.messages.filter((entry) => entry.gmailId === message.gmailId).map((entry) => ({ path, uid: entry.uid }))
      )
      this.labels.set(message.gmailId!, places.map(({ path }) => path).filter((path) => path !== source && path !== all))
      for (const place of places) this.expunge(place.path, place.uid)
      return put(target)
    }
    if (source !== all) this.expunge(source, uid)
    if (source === trash) {
      put(all)
      if (!this.forgetLabels) for (const label of this.labels.get(message.gmailId!) ?? []) put(label)
    }
    return put(target)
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
        const append = this.appending.get(socket)
        if (append) {
          if (pending.length < append.size + 2) return
          this.append(socket, append, pending.slice(0, append.size))
          pending = pending.slice(append.size + 2)
          continue
        }
        const line = pending.slice(0, end)
        pending = pending.slice(end + 2)
        box = this.answer(socket, line, box)
      }
    })
  }

  private append(socket: Socket, { tag, path, flags, cut }: Append, raw: string): void {
    this.appending.delete(socket)
    const messageId = /^Message-ID: (<.+>)\r$/im.exec(raw)?.[1] ?? null
    const subject = /^Subject: (.*)\r$/im.exec(raw)?.[1] ?? ''
    this.add(path, { raw, flags, messageId, subject, from: 'me@example.org' })
    if (cut === 'after') socket.destroy()
    else socket.write(`${tag} OK appended\r\n`)
  }

  private answer(socket: Socket, line: string, box: FakeMailbox | undefined): FakeMailbox | undefined {
    const [, tag, command, rest = ''] = /^(\S+) (UID \w+|\w+) ?(.*)$/i.exec(line) ?? []
    const name = (command ?? '').toUpperCase()
    this.commands.push(name === 'LOGIN' || name === 'AUTHENTICATE' ? name : `${name} ${rest}`.trim())
    const send = (text: string): void => void socket.write(`${text}\r\n`, 'latin1')
    const ok = (text = 'done'): void => send(`${tag} OK ${text}`)
    const openPath = [...this.mailboxes].find(([, entry]) => entry === box)?.[0]
    const named = /^"?([^"(]+?)"?(?: \(|$)/.exec(rest)?.[1]
    const refusedHere =
      this.refuseIn?.command === name &&
      this.refuseIn.path === (name === 'SELECT' || name === 'EXAMINE' ? named : openPath)
    if (this.refuse === name || refusedHere) {
      send(`${tag} NO refused`)
      return box
    }
    if (this.ignore === name) return box
    const cut = this.cut?.command === name ? this.cut.when : null
    if (cut) this.cut = null
    if (cut === 'before') {
      socket.destroy()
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
        const readOnly = name === 'EXAMINE' || this.locked.has(path)
        if (readOnly) this.readOnly.add(socket)
        else this.readOnly.delete(socket)
        ok(readOnly ? '[READ-ONLY] done' : '[READ-WRITE] done')
        return opened
      }
      case 'APPEND': {
        const [, path, flags = '', size] = /^"?([^"(]+?)"? (?:\(([^)]*)\) )?\{(\d+)\}$/.exec(rest) ?? []
        if (!path || !this.mailboxes.has(path)) {
          send(`${tag} NO [TRYCREATE] no such mailbox`)
          return box
        }
        this.appending.set(socket, { tag: tag!, path, flags: flags.split(' ').filter(Boolean), size: Number(size), cut })
        send('+ go ahead')
        return box
      }
      case 'UID STORE': {
        const [, set, sign, list] = /^(\S+) ([+-])FLAGS(?:\.SILENT)? \(([^)]*)\)$/.exec(rest) ?? []
        if (!set || this.readOnly.has(socket)) {
          send(`${tag} NO not allowed`)
          return box
        }
        const highest = Math.max(0, ...box!.messages.map((entry) => entry.uid))
        box!.messages.forEach((message, index) => {
          if (!inSet(set, message.uid, highest)) return
          const same = this.isGmail
            ? [...this.mailboxes.values()].flatMap((entry) => entry.messages).filter((entry) => entry.gmailId === message.gmailId)
            : [message]
          for (const entry of same) {
            for (const flag of list!.split(' ')) sign === '+' ? entry.flags.add(flag) : entry.flags.delete(flag)
            entry.modseq = ++this.modseq
          }
          if (cut !== 'after') send(`* ${index + 1} FETCH (UID ${message.uid} FLAGS (${[...message.flags].join(' ')}))`)
        })
        if (cut === 'after') socket.destroy()
        else ok()
        return box
      }
      case 'UID MOVE': {
        const [, set, path] = /^(\S+) "?([^"]+)"?$/.exec(rest) ?? []
        const supported = this.accessTokens !== null || this.capabilities.includes('MOVE')
        if (!supported || !this.mailboxes.has(path!) || this.readOnly.has(socket)) {
          send(`${tag} NO not possible`)
          return box
        }
        const highest = Math.max(0, ...box!.messages.map((entry) => entry.uid))
        const uids = box!.messages.map((entry) => entry.uid).filter((uid) => inSet(set!, uid, highest))
        const pairs = (this.partialMove ? uids.slice(0, 1) : uids).map((uid) => [uid, this.moveOne(openPath!, uid, path!)])
        if (cut === 'after') {
          socket.destroy()
          return box
        }
        if (this.partialMove) {
          send(`${tag} NO [LIMIT] stopped halfway`)
          return box
        }
        const code = `[COPYUID ${this.mailboxes.get(path!)!.uidValidity} ${pairs.map(([from]) => from).join(',')} ${pairs.map(([, to]) => to).join(',')}]`
        if (this.copyUid === 'untagged') send(`* OK ${code} moved`)
        for (const _ of pairs) if (this.pathOf('\\All') !== openPath || !this.isGmail) send('* 1 EXPUNGE')
        ok(this.copyUid === 'tagged' && pairs.length > 0 ? `${code} done` : 'done')
        return box
      }
      case 'UID SEARCH': {
        const header = /HEADER "?message-id"? "?([^"]+)"?/i.exec(rest)?.[1]
        if (header) {
          const hits = box!.messages.filter((entry) => entry.messageId?.includes(header)).map((entry) => entry.uid)
          send(`* SEARCH ${hits.join(' ')}`.trim())
          ok()
          return box
        }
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
