import Database from 'better-sqlite3'
import type {
  ActivityEntry,
  AttachmentInfo,
  EmailAddress,
  Folder,
  FolderRole,
  MessageCursor,
  MessagePage,
  MessageQuery,
  MessageSummary,
  ProviderId,
  SearchInput,
  ServerSettings,
  SignInMethod
} from '@shared/types'
import { migrate } from './migrations'

export interface StoredAccount {
  id: number
  email: string
  label: string
  username: string
  provider: ProviderId
  signIn: SignInMethod
  /** Which Microsoft account this is, whatever its address. Null for password accounts. */
  microsoftId: string | null
  color: string
  imap: ServerSettings
  smtp: ServerSettings | null
  /** The name that recipients see. */
  senderName: string
  /** Microsoft only: the sign-in allows sending. Password accounts need an SMTP server instead. */
  canSend: boolean
  lastSyncAt: number | null
}

type OptionalColumn = 'signIn' | 'microsoftId' | 'senderName' | 'canSend'

export type NewAccount = Omit<StoredAccount, 'id' | 'color' | 'lastSyncAt' | OptionalColumn> &
  Partial<Pick<StoredAccount, OptionalColumn>>

export interface FolderState {
  id: number
  path: string
  role: FolderRole
  uidValidity: string | null
  highestModseq: string | null
  serverExists: number | null
  lastUid: number | null
  /** null = never synced, 0 = complete. */
  backfillBefore: number | null
}

export interface IncomingMessage {
  uid: number
  dedupeKey: string
  messageId: string | null
  subject: string
  from: EmailAddress
  to: EmailAddress[]
  cc: EmailAddress[]
  date: number
  size: number
  snippet: string
  hasAttachments: boolean
  flags: string[]
}

export interface FlagUpdate {
  uid: number
  flags: string[]
}

export interface MessageLocation {
  folderId: number
  path: string
  uid: number
  uidValidity: string | null
}

/** One place a message is stored in, with what an action needs to know about it. */
export interface MessageCopy extends MessageLocation {
  role: FolderRole
  seen: boolean
  flagged: boolean
}

/** What identifies a message, also after its UID has changed. */
export interface MessageIdentity {
  id: number
  accountId: number
  dedupeKey: string
  /** The Message-ID header. */
  messageId: string | null
  subject: string
}

export interface FolderPlace {
  id: number
  accountId: number
  path: string
  name: string
  role: FolderRole
  uidValidity: string | null
  lastUid: number | null
}

export interface LocalMove {
  messageId: number
  from: { folderId: number; uid: number }
  /** uid is null when it is not known where the message went. */
  to: { folderId: number; uid: number | null; uidValidity: string | null }
  flags: string[]
  /** Gmail: All Mail keeps a message that gets a label. */
  keepSource: boolean
  /** Gmail: trash and spam take a message out of every other folder. */
  onlyThere: boolean
}

export interface ActivityUndo<T> {
  /** Stays when the items are gone, so that removing an account also removes its subjects from the log. */
  accounts: number[]
  items: T[]
}

const MAX_ACTIVITY = 1000
const MAX_ACTIVITY_AGE = 90 * 24 * 60 * 60 * 1000

/** Turns words into FTS5 strings, so that nothing the user types is syntax. The last word may be incomplete. */
export function matchExpression(text: string): string | null {
  // A word of only punctuation has no tokens and cannot be found.
  const words = text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word))
  if (words.length === 0) return null
  return `${words.map((word) => `"${word.replaceAll('"', '""')}"`).join(' AND ')} *`
}

export function searchSql({ accountId, limit, before }: SearchInput, match: string): { text: string; args: unknown[] } {
  return {
    // Sorted before the folders are checked, so that a common word costs one check per listed message.
    text: `WITH hits AS MATERIALIZED (
        SELECT m.id, m.date FROM messages_fts CROSS JOIN messages m ON m.id = messages_fts.rowid
        WHERE messages_fts MATCH ? ${accountId === undefined ? '' : 'AND m.account_id = ?'}
          ${before ? 'AND (m.date, m.id) < (?, ?)' : ''}
        ORDER BY m.date DESC, m.id DESC)
      SELECT id FROM hits WHERE EXISTS (
        SELECT 1 FROM message_locations l JOIN folders f ON f.id = l.folder_id
        WHERE l.message_id = hits.id AND f.role NOT IN ('trash', 'junk')) LIMIT ?`,
    args: [match, ...(accountId === undefined ? [] : [accountId]), ...(before ? [before.date, before.id] : []), limit + 1]
  }
}

export interface StoredBody {
  html: string | null
  text: string | null
  attachments: AttachmentInfo[]
}

export interface StoredMessage extends MessageSummary {
  to: EmailAddress[]
  cc: EmailAddress[]
}

const COLORS = ['#4f8cff', '#ff7a59', '#2fbf8f', '#b57bff', '#f2b134', '#ff5d8f', '#22b8cf', '#94c11f']

const ROLE_ORDER = `CASE f.role WHEN 'inbox' THEN 0 WHEN 'sent' THEN 1 WHEN 'drafts' THEN 2 WHEN 'archive' THEN 3
  WHEN 'other' THEN 4 WHEN 'all' THEN 5 WHEN 'junk' THEN 6 ELSE 7 END`

const SUMMARY = `m.id, m.account_id AS accountId, m.subject, m.from_name AS fromName,
  m.from_address AS fromAddress, m.date, m.snippet, m.has_attachments AS hasAttachments`

type SummaryRow = Omit<MessageSummary, 'seen' | 'flagged' | 'hasAttachments'> & {
  seen: number
  flagged: number
  hasAttachments: number
}

const toSummary = (row: SummaryRow): MessageSummary => ({
  id: row.id,
  accountId: row.accountId,
  folderId: row.folderId,
  subject: row.subject,
  fromName: row.fromName,
  fromAddress: row.fromAddress,
  date: row.date,
  snippet: row.snippet,
  seen: row.seen === 1,
  flagged: row.flagged === 1,
  hasAttachments: row.hasAttachments === 1
})

const flagColumns = (flags: string[]): { seen: number; flagged: number; flags: string } => {
  const lower = new Set(flags.map((flag) => flag.toLowerCase()))
  return {
    seen: lower.has('\\seen') ? 1 : 0,
    flagged: lower.has('\\flagged') ? 1 : 0,
    flags: [...flags].sort().join(' ')
  }
}

/** One page plus one row, which tells whether there is a next page. Exported for the query plan test. */
export function pageSql({ view, limit, before }: MessageQuery): { text: string; args: number[] } {
  const position = before ? [before.date, before.id] : []
  if (view.kind === 'folder') {
    // The same mail can be twice in one folder under different UIDs; only the newest UID is listed.
    const same = 'FROM message_locations d WHERE d.message_id = l.message_id AND d.folder_id = l.folder_id'
    return {
      text: `SELECT ${SUMMARY}, l.folder_id AS folderId,
          (SELECT MIN(d.seen) ${same}) AS seen, (SELECT MAX(d.flagged) ${same}) AS flagged
        FROM message_locations l CROSS JOIN messages m ON m.id = l.message_id
        WHERE l.folder_id = ? ${before ? 'AND (l.date, l.message_id) < (?, ?)' : ''}
          AND NOT EXISTS (SELECT 1 ${same} AND d.uid > l.uid)
        ORDER BY l.date DESC, l.message_id DESC LIMIT ?`,
      args: [view.folderId, ...position, limit + 1]
    }
  }
  const filter = { all: '', unread: 'AND m.inbox_seen = 0', flagged: 'AND m.inbox_flagged = 1' }[view.filter]
  return {
    text: `SELECT ${SUMMARY}, m.inbox_folder_id AS folderId, m.inbox_seen AS seen, m.inbox_flagged AS flagged
      FROM messages m WHERE m.in_inbox = 1 ${filter} ${before ? 'AND (m.date, m.id) < (?, ?)' : ''}
      ORDER BY m.date DESC, m.id DESC LIMIT ?`,
    args: [...position, limit + 1]
  }
}

/** All SQL lives here. Synchronous, and free of Electron so it can move to a utilityProcess. */
export class MailStore {
  readonly db: Database.Database
  private readonly statements = new Map<string, Database.Statement>()

  constructor(file: string) {
    this.db = new Database(file)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = NORMAL')
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('busy_timeout = 5000')
    migrate(this.db)
  }

  close(): void {
    this.statements.clear()
    this.db.close()
  }

  private sql(text: string): Database.Statement {
    let statement = this.statements.get(text)
    if (!statement) {
      statement = this.db.prepare(text)
      this.statements.set(text, statement)
    }
    return statement
  }

  // Accounts

  addAccount(input: NewAccount, secret: Buffer): StoredAccount {
    const id = this.db.transaction(() => {
      const used = new Map<string, number>()
      for (const { color } of this.sql('SELECT color FROM accounts').all() as { color: string }[]) {
        used.set(color, (used.get(color) ?? 0) + 1)
      }
      const color = COLORS.reduce((best, next) => ((used.get(next) ?? 0) < (used.get(best) ?? 0) ? next : best))
      const { lastInsertRowid } = this.sql(
        `INSERT INTO accounts (email, label, username, provider, sign_in, microsoft_id, color, imap_json, smtp_json,
           sender_name, can_send, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        input.email,
        input.label,
        input.username,
        input.provider,
        input.signIn ?? 'password',
        input.microsoftId ?? null,
        color,
        JSON.stringify(input.imap),
        input.smtp ? JSON.stringify(input.smtp) : null,
        input.senderName ?? '',
        input.canSend ? 1 : 0,
        Date.now()
      )
      this.saveSecret(Number(lastInsertRowid), secret)
      return Number(lastInsertRowid)
    })()
    return this.getAccount(id)!
  }

  listAccounts(): StoredAccount[] {
    const rows = this.sql(
      `SELECT id, email, label, username, provider, sign_in AS signIn, microsoft_id AS microsoftId, color, imap_json AS imap, smtp_json AS smtp,
         sender_name AS senderName, can_send AS canSend, last_sync_at AS lastSyncAt FROM accounts ORDER BY id`
    ).all() as (Omit<StoredAccount, 'imap' | 'smtp' | 'canSend'> & { imap: string; smtp: string | null; canSend: number })[]
    return rows.map((row) => ({
      ...row,
      imap: JSON.parse(row.imap) as ServerSettings,
      smtp: row.smtp ? (JSON.parse(row.smtp) as ServerSettings) : null,
      canSend: row.canSend === 1
    }))
  }

  getAccount(id: number): StoredAccount | null {
    return this.listAccounts().find((account) => account.id === id) ?? null
  }

  hasEmail(email: string): boolean {
    return this.sql('SELECT 1 FROM accounts WHERE email = ?').get(email) !== undefined
  }

  removeAccount(id: number): void {
    this.db.transaction(() => {
      // Messages first: it spares the triggers from refreshing rows that are about to go.
      this.sql('DELETE FROM messages WHERE account_id = ?').run(id)
      this.sql('DELETE FROM accounts WHERE id = ?').run(id)
      this.forgetActivity(id)
    })()
  }

  setLastSync(id: number, at: number): void {
    this.sql('UPDATE accounts SET last_sync_at = ? WHERE id = ?').run(at, id)
  }

  getSecret(accountId: number): Buffer | null {
    const row = this.sql('SELECT secret FROM credentials WHERE account_id = ?').get(accountId) as
      | { secret: Buffer }
      | undefined
    return row?.secret ?? null
  }

  saveSecret(accountId: number, secret: Buffer): void {
    this.sql(
      'INSERT INTO credentials (account_id, secret) VALUES (?, ?) ON CONFLICT (account_id) DO UPDATE SET secret = excluded.secret'
    ).run(accountId, secret)
  }

  /** After a new sign-in, which may use a different name for the same mailbox. */
  saveLogin(accountId: number, username: string, canSend: boolean, secret: Buffer): void {
    this.db.transaction(() => {
      this.sql('UPDATE accounts SET username = ? WHERE id = ?').run(username, accountId)
      this.setCanSend(accountId, canSend)
      this.saveSecret(accountId, secret)
    })()
  }

  setCanSend(accountId: number, canSend: boolean): void {
    this.sql('UPDATE accounts SET can_send = ? WHERE id = ?').run(canSend ? 1 : 0, accountId)
  }

  saveSending(accountId: number, senderName: string, smtp: ServerSettings | null): void {
    this.sql('UPDATE accounts SET sender_name = ?, smtp_json = ? WHERE id = ?').run(
      senderName,
      smtp ? JSON.stringify(smtp) : null,
      accountId
    )
  }

  // Folders

  listFolders(): Folder[] {
    return this.sql(
      `SELECT f.id, f.account_id AS accountId, f.path, f.name, f.role,
         (SELECT COUNT(DISTINCT l.message_id) FROM message_locations l WHERE l.folder_id = f.id AND l.seen = 0) AS unread
       FROM folders f ORDER BY f.account_id, ${ROLE_ORDER}, f.path COLLATE NOCASE`
    ).all() as Folder[]
  }

  /** Inbox first, then the order in which the folders should be synced. */
  folderStates(accountId: number): FolderState[] {
    return this.sql(
      `SELECT f.id, f.path, f.role, f.uidvalidity AS uidValidity, f.highestmodseq AS highestModseq,
         f.server_exists AS serverExists, f.last_uid AS lastUid, f.backfill_before AS backfillBefore
       FROM folders f WHERE f.account_id = ? ORDER BY ${ROLE_ORDER}, f.path COLLATE NOCASE`
    ).all(accountId) as FolderState[]
  }

  /** Makes the stored folder list match the server's. Returns true when something changed. */
  replaceFolders(accountId: number, folders: { path: string; name: string; role: FolderRole }[]): boolean {
    return this.db.transaction(() => {
      let changed = false
      const existing = new Map(this.folderStates(accountId).map((folder) => [folder.path, folder]))
      for (const folder of folders) {
        const known = existing.get(folder.path)
        existing.delete(folder.path)
        if (!known) {
          this.sql('INSERT INTO folders (account_id, path, name, role) VALUES (?, ?, ?, ?)').run(
            accountId,
            folder.path,
            folder.name,
            folder.role
          )
          changed = true
        } else if (known.role !== folder.role) {
          this.sql('UPDATE folders SET role = ? WHERE id = ?').run(folder.role, known.id)
          // Fires the trigger that recomputes the inbox columns.
          this.sql('UPDATE message_locations SET seen = seen WHERE folder_id = ?').run(known.id)
          changed = true
        }
      }
      for (const gone of existing.values()) {
        this.sql('DELETE FROM folders WHERE id = ?').run(gone.id)
        changed = true
      }
      return changed
    })()
  }

  /** Forgets every UID of a folder and starts over, for a first sync or a new UIDVALIDITY. */
  resetFolder(
    folderId: number,
    state: { uidValidity: string; lastUid: number; highestModseq: string | null; serverExists: number }
  ): void {
    this.db.transaction(() => {
      this.sql('DELETE FROM message_locations WHERE folder_id = ?').run(folderId)
      this.sql(
        `UPDATE folders SET uidvalidity = ?, uidnext = ?, highestmodseq = ?, server_exists = ?, last_uid = ?,
           backfill_before = ? WHERE id = ?`
      ).run(
        state.uidValidity,
        state.lastUid + 1,
        state.highestModseq,
        state.serverExists,
        state.lastUid,
        state.serverExists > 0 ? state.lastUid + 1 : 0,
        folderId
      )
    })()
  }

  commitFolder(
    folderId: number,
    state: { lastUid: number; highestModseq: string | null; serverExists: number }
  ): void {
    this.sql(
      'UPDATE folders SET last_uid = ?, uidnext = ?, highestmodseq = ?, server_exists = ? WHERE id = ?'
    ).run(state.lastUid, state.lastUid + 1, state.highestModseq, state.serverExists, folderId)
  }

  setBackfill(folderId: number, before: number): void {
    this.sql('UPDATE folders SET backfill_before = ? WHERE id = ?').run(before, folderId)
  }

  // Messages

  knownKeys(accountId: number, keys: string[]): Set<string> {
    const find = this.sql('SELECT 1 FROM messages WHERE account_id = ? AND dedupe_key = ?')
    return new Set(keys.filter((key) => find.get(accountId, key) !== undefined))
  }

  /** Saves a batch in one transaction, together with the backfill cursor that covers it. */
  saveMessages(accountId: number, folderId: number, batch: IncomingMessage[], backfillBefore?: number): void {
    const insert = this.sql(
      `INSERT INTO messages (account_id, dedupe_key, message_id, subject, from_name, from_address, to_json, cc_json,
         date, size, snippet, has_attachments) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (account_id, dedupe_key) DO NOTHING`
    )
    const find = this.sql('SELECT id, date FROM messages WHERE account_id = ? AND dedupe_key = ?')
    const index = this.sql('INSERT INTO messages_fts (rowid, subject, sender, body) VALUES (?, ?, ?, ?)')
    const locate = this.sql(
      `INSERT INTO message_locations (folder_id, uid, message_id, date, seen, flagged, flags)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (folder_id, uid) DO UPDATE SET seen = excluded.seen, flagged = excluded.flagged, flags = excluded.flags`
    )
    this.db.transaction(() => {
      for (const message of batch) {
        const inserted = insert.run(
          accountId,
          message.dedupeKey,
          message.messageId,
          message.subject,
          message.from.name,
          message.from.address,
          JSON.stringify(message.to),
          JSON.stringify(message.cc),
          message.date,
          message.size,
          message.snippet,
          message.hasAttachments ? 1 : 0
        )
        const row = find.get(accountId, message.dedupeKey) as { id: number; date: number }
        if (inserted.changes > 0) {
          index.run(row.id, message.subject, `${message.from.name} ${message.from.address}`, message.snippet)
        }
        const { seen, flagged, flags } = flagColumns(message.flags)
        locate.run(folderId, message.uid, row.id, row.date, seen, flagged, flags)
      }
      if (backfillBefore !== undefined) this.setBackfill(folderId, backfillBefore)
    })()
  }

  /** UIDs that are not stored locally are ignored. Returns how many rows really changed. */
  updateFlags(folderId: number, updates: FlagUpdate[]): number {
    const update = this.sql(
      'UPDATE message_locations SET seen = ?, flagged = ?, flags = ? WHERE folder_id = ? AND uid = ? AND flags <> ?'
    )
    return this.db.transaction(() => {
      let changed = 0
      for (const { uid, flags: list } of updates) {
        const { seen, flagged, flags } = flagColumns(list)
        changed += update.run(seen, flagged, flags, folderId, uid, flags).changes
      }
      return changed
    })()
  }

  deleteUids(folderId: number, uids: number[]): number {
    const remove = this.sql('DELETE FROM message_locations WHERE folder_id = ? AND uid = ?')
    return this.db.transaction(() => uids.reduce((count, uid) => count + remove.run(folderId, uid).changes, 0))()
  }

  /** Highest UID first. */
  localUids(folderId: number, limit = -1): number[] {
    return this.sql('SELECT uid FROM message_locations WHERE folder_id = ? ORDER BY uid DESC LIMIT ?')
      .pluck()
      .all(folderId, limit) as number[]
  }

  /** Messages that are in no folder any more. Kept until the end of a pass so that a move keeps its cached body. */
  deleteOrphans(accountId: number): void {
    this.sql(
      `DELETE FROM messages WHERE account_id = ?
         AND NOT EXISTS (SELECT 1 FROM message_locations l WHERE l.message_id = messages.id)`
    ).run(accountId)
  }

  listMessages(query: MessageQuery): MessagePage {
    const { text, args } = pageSql(query)
    const rows = this.sql(text).all(...args) as SummaryRow[]
    const messages = rows.slice(0, query.limit).map(toSummary)
    const last = messages[messages.length - 1]
    const next: MessageCursor | null = rows.length > query.limit && last ? { date: last.date, id: last.id } : null
    return { messages, next }
  }

  getMessage(id: number): StoredMessage | null {
    const row = this.sql(
      `SELECT ${SUMMARY}, m.to_json AS toJson, m.cc_json AS ccJson, l.folder_id AS folderId,
         MIN(l.seen) AS seen, MAX(l.flagged) AS flagged
       FROM messages m JOIN message_locations l ON l.message_id = m.id JOIN folders f ON f.id = l.folder_id
       WHERE m.id = ? GROUP BY l.folder_id ORDER BY ${ROLE_ORDER} LIMIT 1`
    ).get(id) as (SummaryRow & { toJson: string; ccJson: string }) | undefined
    if (!row) return null
    return {
      ...toSummary(row),
      to: JSON.parse(row.toJson) as EmailAddress[],
      cc: JSON.parse(row.ccJson) as EmailAddress[]
    }
  }

  locations(messageId: number): MessageLocation[] {
    return this.sql(
      `SELECT l.folder_id AS folderId, f.path, l.uid, f.uidvalidity AS uidValidity
       FROM message_locations l JOIN folders f ON f.id = l.folder_id
       WHERE l.message_id = ? ORDER BY ${ROLE_ORDER}, l.uid DESC`
    ).all(messageId) as MessageLocation[]
  }

  // Actions

  private findFolder(where: string, ...args: (number | string)[]): FolderPlace | null {
    const row = this.sql(
      `SELECT id, account_id AS accountId, path, name, role, uidvalidity AS uidValidity, last_uid AS lastUid
       FROM folders WHERE ${where} LIMIT 1`
    ).get(...args) as FolderPlace | undefined
    return row ?? null
  }

  folder(id: number): FolderPlace | null {
    return this.findFolder('id = ?', id)
  }

  folderByRole(accountId: number, role: FolderRole): FolderPlace | null {
    return this.findFolder('account_id = ? AND role = ?', accountId, role)
  }

  /** By path, because a folder that was gone for a while comes back with a new id. */
  folderAt(accountId: number, { path }: { path: string }): FolderPlace | null {
    return this.findFolder('account_id = ? AND path = ?', accountId, path)
  }

  /** Changes one flag of one copy, or of every copy, and leaves the other flags alone. */
  setFlag(
    messageId: number,
    copy: { folderId: number; uid: number } | null,
    flag: '\\Seen' | '\\Flagged',
    on: boolean
  ): void {
    const rows = this.sql('SELECT folder_id AS folderId, uid, flags FROM message_locations WHERE message_id = ?').all(
      messageId
    ) as { folderId: number; uid: number; flags: string }[]
    for (const { folderId, uid, flags } of rows) {
      if (copy && (copy.folderId !== folderId || copy.uid !== uid)) continue
      const others = flags.split(' ').filter((entry) => entry && entry.toLowerCase() !== flag.toLowerCase())
      this.updateFlags(folderId, [{ uid, flags: on ? [...others, flag] : others }])
    }
  }

  identity(messageId: number): MessageIdentity | null {
    const row = this.sql(
      `SELECT id, account_id AS accountId, dedupe_key AS dedupeKey, message_id AS messageId, subject
       FROM messages WHERE id = ?`
    ).get(messageId) as MessageIdentity | undefined
    return row ?? null
  }

  messageByKey(accountId: number, dedupeKey: string): number | null {
    const row = this.sql('SELECT id FROM messages WHERE account_id = ? AND dedupe_key = ?').get(accountId, dedupeKey)
    return (row as { id: number } | undefined)?.id ?? null
  }

  /** Inbox first. */
  copies(messageId: number): MessageCopy[] {
    const rows = this.sql(
      `SELECT l.folder_id AS folderId, f.path, f.role, l.uid, f.uidvalidity AS uidValidity, l.seen, l.flagged
       FROM message_locations l JOIN folders f ON f.id = l.folder_id
       WHERE l.message_id = ? ORDER BY ${ROLE_ORDER}, l.uid DESC`
    ).all(messageId) as (Omit<MessageCopy, 'seen' | 'flagged'> & { seen: number; flagged: number })[]
    return rows.map((row) => ({ ...row, seen: row.seen === 1, flagged: row.flagged === 1 }))
  }

  /** Repeats locally what the server has confirmed. Returns false when the message is in no known folder now. */
  applyMove({ messageId, from, to, flags, keepSource, onlyThere }: LocalMove): boolean {
    return this.db.transaction(() => {
      if (!keepSource) {
        this.sql('DELETE FROM message_locations WHERE folder_id = ? AND uid = ?').run(from.folderId, from.uid)
      }
      if (onlyThere) {
        this.sql('DELETE FROM message_locations WHERE message_id = ? AND folder_id <> ?').run(messageId, to.folderId)
      }
      if (to.uid !== null) {
        const columns = flagColumns(flags)
        // Only where this UID means something: the folder has been synced and was not replaced since.
        this.sql(
          `INSERT INTO message_locations (folder_id, uid, message_id, date, seen, flagged, flags)
           SELECT f.id, ?, m.id, m.date, ?, ?, ? FROM folders f JOIN messages m ON m.id = ?
           WHERE f.id = ? AND f.uidvalidity = ? AND f.last_uid IS NOT NULL
           ON CONFLICT (folder_id, uid) DO NOTHING`
        ).run(to.uid, columns.seen, columns.flagged, columns.flags, messageId, to.folderId, to.uidValidity)
      }
      return this.sql('SELECT 1 FROM message_locations WHERE message_id = ?').get(messageId) !== undefined
    })()
  }

  // Activity

  addActivity(actor: ActivityEntry['actor'], action: ActivityEntry['action'], target: string | null): number {
    return this.db.transaction(() => {
      const now = Date.now()
      const id = Number(
        this.sql(
          `INSERT INTO activity (at, agent_label, action, target, count, subjects_json) VALUES (?, ?, ?, ?, 0, '[]')`
        ).run(now, actor.kind === 'agent' ? actor.label : null, action, target).lastInsertRowid
      )
      this.sql('DELETE FROM activity WHERE id <= ? OR at < ?').run(id - MAX_ACTIVITY, now - MAX_ACTIVITY_AGE)
      return id
    })()
  }

  updateActivity(id: number, count: number, subjects: string[], undo: ActivityUndo<unknown>): void {
    this.sql('UPDATE activity SET count = ?, subjects_json = ?, undo_json = ? WHERE id = ?').run(
      count,
      JSON.stringify(subjects),
      JSON.stringify(undo),
      id
    )
  }

  /** `undo` is what is still left to undo. */
  saveUndo(id: number, undo: ActivityUndo<unknown>): void {
    this.sql('UPDATE activity SET undo_json = ?, undone_at = ? WHERE id = ?').run(
      JSON.stringify(undo),
      undo.items.length === 0 ? Date.now() : null,
      id
    )
  }

  getUndo<T>(id: number): { actor: ActivityEntry['actor']; undone: boolean; undo: ActivityUndo<T> } | null {
    const row = this.sql(
      'SELECT agent_label AS label, undo_json AS undo, undone_at AS undoneAt FROM activity WHERE id = ?'
    ).get(id) as { label: string | null; undo: string | null; undoneAt: number | null } | undefined
    if (!row) return null
    return {
      actor: row.label === null ? { kind: 'user' } : { kind: 'agent', label: row.label },
      undone: row.undoneAt !== null,
      undo: row.undo ? (JSON.parse(row.undo) as ActivityUndo<T>) : { accounts: [], items: [] }
    }
  }

  listActivity(): ActivityEntry[] {
    const rows = this.sql(
      `SELECT id, at, agent_label AS label, action, target, count, subjects_json AS subjects, undone_at AS undoneAt,
         COALESCE(json_array_length(undo_json, '$.items'), 0) AS undoable
       FROM activity ORDER BY id DESC LIMIT 100`
    ).all() as (Pick<ActivityEntry, 'id' | 'at' | 'action' | 'target' | 'count'> & {
      label: string | null
      subjects: string
      undoneAt: number | null
      undoable: number
    })[]
    return rows.map(({ label, subjects, undoneAt, undoable, ...entry }) => ({
      ...entry,
      actor: label === null ? { kind: 'user' } : { kind: 'agent', label },
      subjects: JSON.parse(subjects) as string[],
      canUndo: undoneAt === null && undoable > 0,
      undone: undoneAt !== null
    }))
  }

  /** Removing an account also removes what the log knows about its mail. */
  private forgetActivity(accountId: number): void {
    const rows = this.sql('SELECT id, undo_json AS undo FROM activity WHERE undo_json IS NOT NULL').all() as {
      id: number
      undo: string
    }[]
    for (const { id, undo } of rows) {
      const { accounts, items } = JSON.parse(undo) as ActivityUndo<{ accountId: number }>
      if (!accounts.includes(accountId)) continue
      const rest = accounts.filter((other) => other !== accountId)
      if (rest.length === 0) {
        this.sql('DELETE FROM activity WHERE id = ?').run(id)
      } else {
        const left = { accounts: rest, items: items.filter((item) => item.accountId !== accountId) }
        this.sql(`UPDATE activity SET undo_json = ?, subjects_json = '[]' WHERE id = ?`).run(JSON.stringify(left), id)
      }
    }
  }

  // Search

  search(input: SearchInput): MessagePage {
    const match = matchExpression(input.text)
    if (!match) return { messages: [], next: null }
    const { text, args } = searchSql(input, match)
    const ids = this.sql(text).pluck().all(...args) as number[]
    const messages = ids.slice(0, input.limit).map((id): MessageSummary => {
      const { to: _to, cc: _cc, ...summary } = this.getMessage(id)!
      return summary
    })
    const last = messages[messages.length - 1]
    return { messages, next: ids.length > input.limit && last ? { date: last.date, id: last.id } : null }
  }

  // People

  /** Everybody who sent mail, by address and name. Answered from an index alone. */
  senders(): { address: string; name: string; count: number; last: number }[] {
    return this.sql(
      `SELECT from_address AS address, from_name AS name, COUNT(*) AS count, MAX(date) AS last
       FROM messages GROUP BY from_address, from_name`
    ).all() as { address: string; name: string; count: number; last: number }[]
  }

  /** Senders of mail that is in junk or trash. */
  unwantedSenders(): { address: string; count: number }[] {
    return this.sql(
      `SELECT m.from_address AS address, COUNT(DISTINCT m.id) AS count
       FROM folders f CROSS JOIN message_locations l ON l.folder_id = f.id CROSS JOIN messages m ON m.id = l.message_id
       WHERE f.role IN ('junk', 'trash') GROUP BY m.from_address`
    ).all() as { address: string; count: number }[]
  }

  /** Recipients of the newest sent mail, newest first. */
  sentRecipients(limit: number): { to: EmailAddress[]; cc: EmailAddress[]; date: number }[] {
    const rows = this.sql(
      `SELECT m.to_json AS toJson, m.cc_json AS ccJson, m.date
       FROM folders f CROSS JOIN message_locations l ON l.folder_id = f.id CROSS JOIN messages m ON m.id = l.message_id
       WHERE f.role = 'sent' ORDER BY l.date DESC LIMIT ?`
    ).all(limit) as { toJson: string; ccJson: string; date: number }[]
    return rows.map(({ toJson, ccJson, date }) => ({
      to: JSON.parse(toJson) as EmailAddress[],
      cc: JSON.parse(ccJson) as EmailAddress[],
      date
    }))
  }

  // Bodies

  getBody(messageId: number): StoredBody | null {
    const row = this.sql('SELECT html, text, attachments_json AS attachments FROM bodies WHERE message_id = ?').get(
      messageId
    ) as { html: string | null; text: string | null; attachments: string } | undefined
    return row ? { ...row, attachments: JSON.parse(row.attachments) as AttachmentInfo[] } : null
  }

  /** Returns false when the message was deleted in the meantime. `searchText` replaces the snippet in the index. */
  saveBody(messageId: number, body: StoredBody, snippet: string, searchText: string): boolean {
    return this.db.transaction(() => {
      const message = this.sql(
        `SELECT subject, from_name || ' ' || from_address AS sender FROM messages WHERE id = ?`
      ).get(messageId) as { subject: string; sender: string } | undefined
      if (!message) return false
      this.sql(
        'INSERT OR REPLACE INTO bodies (message_id, html, text, attachments_json, fetched_at) VALUES (?, ?, ?, ?, ?)'
      ).run(messageId, body.html, body.text, JSON.stringify(body.attachments), Date.now())
      this.sql(`UPDATE messages SET snippet = ? WHERE id = ? AND snippet = ''`).run(snippet, messageId)
      this.sql('INSERT OR REPLACE INTO messages_fts (rowid, subject, sender, body) VALUES (?, ?, ?, ?)').run(
        messageId,
        message.subject,
        message.sender,
        searchText
      )
      return true
    })()
  }
}
