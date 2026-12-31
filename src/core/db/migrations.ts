import type { Database } from 'better-sqlite3'

/** Keeps the denormalized inbox columns on messages correct whatever code path changes a location. */
const refreshInbox = (row: 'NEW' | 'OLD'): string => `
  UPDATE messages SET (in_inbox, inbox_seen, inbox_flagged, inbox_folder_id) = (
    SELECT COUNT(*) > 0, COALESCE(MIN(l.seen), 0), COALESCE(MAX(l.flagged), 0), MIN(f.id)
    FROM message_locations l JOIN folders f ON f.id = l.folder_id
    WHERE l.message_id = ${row}.message_id AND f.role = 'inbox'
  ) WHERE id = ${row}.message_id;`

/** Append only: never edit a migration that has shipped. The index + 1 is the schema version. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    label TEXT NOT NULL,
    username TEXT NOT NULL,
    provider TEXT NOT NULL,
    color TEXT NOT NULL,
    imap_json TEXT NOT NULL,
    smtp_json TEXT,
    last_sync_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE credentials (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    secret BLOB NOT NULL
  );

  CREATE TABLE folders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    uidvalidity TEXT,
    uidnext INTEGER,
    highestmodseq TEXT,
    server_exists INTEGER,
    -- Highest UID already synced. NULL until the first sync of the folder.
    last_uid INTEGER,
    -- Mail with a UID below this is not downloaded yet. 0 = everything is.
    backfill_before INTEGER,
    UNIQUE (account_id, path)
  );

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    dedupe_key TEXT NOT NULL,
    message_id TEXT,
    subject TEXT NOT NULL,
    from_name TEXT NOT NULL,
    from_address TEXT NOT NULL,
    to_json TEXT NOT NULL,
    cc_json TEXT NOT NULL,
    date INTEGER NOT NULL,
    size INTEGER NOT NULL,
    snippet TEXT NOT NULL,
    has_attachments INTEGER NOT NULL,
    in_inbox INTEGER NOT NULL DEFAULT 0,
    inbox_seen INTEGER NOT NULL DEFAULT 0,
    inbox_flagged INTEGER NOT NULL DEFAULT 0,
    inbox_folder_id INTEGER,
    UNIQUE (account_id, dedupe_key)
  );
  CREATE INDEX messages_inbox ON messages (date DESC, id DESC) WHERE in_inbox = 1;
  CREATE INDEX messages_inbox_unread ON messages (date DESC, id DESC) WHERE in_inbox = 1 AND inbox_seen = 0;
  CREATE INDEX messages_inbox_flagged ON messages (date DESC, id DESC) WHERE in_inbox = 1 AND inbox_flagged = 1;

  CREATE TABLE message_locations (
    folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    uid INTEGER NOT NULL,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    -- Copy of messages.date so that a folder page is a single index range scan.
    date INTEGER NOT NULL,
    seen INTEGER NOT NULL,
    flagged INTEGER NOT NULL,
    flags TEXT NOT NULL,
    PRIMARY KEY (folder_id, uid)
  ) WITHOUT ROWID;
  CREATE INDEX locations_page ON message_locations (folder_id, date DESC, message_id DESC);
  CREATE INDEX locations_message ON message_locations (message_id);
  CREATE INDEX locations_unread ON message_locations (folder_id, message_id) WHERE seen = 0;

  CREATE TRIGGER locations_insert AFTER INSERT ON message_locations BEGIN ${refreshInbox('NEW')} END;
  CREATE TRIGGER locations_delete AFTER DELETE ON message_locations BEGIN ${refreshInbox('OLD')} END;
  CREATE TRIGGER locations_update AFTER UPDATE OF seen, flagged ON message_locations BEGIN ${refreshInbox('NEW')} END;

  CREATE TABLE bodies (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    html TEXT,
    text TEXT,
    attachments_json TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );

  CREATE VIRTUAL TABLE messages_fts USING fts5 (
    subject, sender, body, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = OLD.id;
  END;
  `,
  // Accounts from before this version all use a password. credentials.secret holds the encrypted
  // password or, for sign_in = 'microsoft', the encrypted refresh token.
  `
  ALTER TABLE accounts ADD COLUMN sign_in TEXT NOT NULL DEFAULT 'password';
  -- Tenant and object ID. Unlike the address they never change.
  ALTER TABLE accounts ADD COLUMN microsoft_id TEXT;
  CREATE UNIQUE INDEX accounts_microsoft_id ON accounts (microsoft_id) WHERE microsoft_id IS NOT NULL;
  `,
  `
  CREATE TABLE activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    -- NULL = the user, otherwise the name of the agent connection or run.
    agent_label TEXT,
    action TEXT NOT NULL,
    target TEXT,
    count INTEGER NOT NULL,
    subjects_json TEXT NOT NULL,
    -- What undoing needs. NULL when it cannot be undone.
    undo_json TEXT,
    undone_at INTEGER
  );

  CREATE TABLE agent_connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    label TEXT NOT NULL,
    access TEXT NOT NULL,
    token_hash BLOB NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );

  CREATE TABLE agent_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    text TEXT,
    error TEXT
  );

  -- Server mode only: the owner's login and browser sessions.
  CREATE TABLE owner (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    changed_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    token_hash BLOB PRIMARY KEY,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  `
  ALTER TABLE accounts ADD COLUMN sender_name TEXT NOT NULL DEFAULT '';
  -- Microsoft only: the sign-in allows sending. Accounts from before this version allowed only reading.
  ALTER TABLE accounts ADD COLUMN can_send INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    recipients_to TEXT NOT NULL,
    recipients_cc TEXT NOT NULL,
    recipients_bcc TEXT NOT NULL,
    subject TEXT NOT NULL,
    text TEXT NOT NULL,
    -- Message-IDs that tie a reply to its conversation. The second is a list, oldest first.
    in_reply_to TEXT,
    reply_references TEXT,
    updated_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'editing',
    send_at INTEGER,
    error TEXT
  );
  CREATE INDEX drafts_account ON drafts (account_id);

  CREATE TABLE draft_attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    data BLOB NOT NULL
  );
  CREATE INDEX draft_attachments_draft ON draft_attachments (draft_id);

  -- Lets the suggestions for recipients group every sender without reading the messages themselves.
  CREATE INDEX messages_sender ON messages (from_address, from_name, date);
  `
]

/** `target` is for tests, which need databases from older versions. */
export function migrate(db: Database, target = MIGRATIONS.length): void {
  const current = db.pragma('user_version', { simple: true }) as number
  if (current > MIGRATIONS.length) {
    throw new Error('This mail database was created by a newer version of Mamail.')
  }
  for (let version = current; version < target; version++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version]!)
      db.pragma(`user_version = ${version + 1}`)
    })()
  }
}
