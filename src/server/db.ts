// Inkwell keeps two SQLite databases, on purpose:
//
//   mail.db   the copy of the mailbox: every message, its raw source, the search index, contacts.
//             All of it can be downloaded again from the mail provider, so backups leave it out.
//   state.db  what only exists here: what you deleted, archived, labelled or called spam, your
//             rules, the spam filter's training, drafts, paired devices, settings. Small; backed up.
//
// state.db is attached to the same connection as `st`, so queries can join the two.
// Messages and their state meet on `key`, a stable id for a message (see messageKey in ingest.ts)
// that survives downloading everything again, even from another provider.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const MAIL_SCHEMA = `
CREATE TABLE IF NOT EXISTS folders (
  path          TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  special       TEXT,               -- \\Inbox \\Sent \\Drafts \\Trash \\Junk \\Archive or NULL
  uidvalidity   INTEGER,
  last_sync     INTEGER,
  server_count  INTEGER NOT NULL DEFAULT 0,
  local_count   INTEGER NOT NULL DEFAULT 0,
  seen_on_server INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS messages (
  id              INTEGER PRIMARY KEY,
  key             TEXT NOT NULL,
  folder          TEXT NOT NULL,
  uidvalidity     INTEGER NOT NULL,
  uid             INTEGER NOT NULL,
  email_id        TEXT,
  message_id      TEXT,
  in_reply_to     TEXT,
  refs            TEXT,
  thread          TEXT NOT NULL,
  date            INTEGER NOT NULL,
  from_name       TEXT NOT NULL DEFAULT '',
  from_addr       TEXT NOT NULL DEFAULT '',
  to_json         TEXT NOT NULL DEFAULT '[]',
  cc_json         TEXT NOT NULL DEFAULT '[]',
  reply_to        TEXT,
  subject         TEXT NOT NULL DEFAULT '',
  snippet         TEXT NOT NULL DEFAULT '',
  seen            INTEGER NOT NULL DEFAULT 0,
  flagged         INTEGER NOT NULL DEFAULT 0,
  answered        INTEGER NOT NULL DEFAULT 0,
  attachments     INTEGER NOT NULL DEFAULT 0,
  size            INTEGER NOT NULL DEFAULT 0,
  unsubscribe     TEXT,
  rule_spam       INTEGER,          -- set by your rules (1 spam, 0 never spam), NULL = no rule
  auto_spam       REAL,             -- the trained filter's score, 0..1, NULL = not scored
  red_score       INTEGER,          -- red flags (redflags.ts), summed weights, NULL = not checked
  added_at        INTEGER NOT NULL,
  UNIQUE (folder, uidvalidity, uid)
);
CREATE INDEX IF NOT EXISTS messages_folder_date ON messages (folder, date DESC);
CREATE INDEX IF NOT EXISTS messages_date ON messages (date DESC);
CREATE INDEX IF NOT EXISTS messages_key ON messages (key);
CREATE INDEX IF NOT EXISTS messages_thread ON messages (thread, date);
CREATE INDEX IF NOT EXISTS messages_from ON messages (from_addr);
CREATE INDEX IF NOT EXISTS messages_email_id ON messages (email_id);

-- The raw message, gzip'd. Kept so attachments and HTML can be shown without asking the provider.
CREATE TABLE IF NOT EXISTS sources (
  id    INTEGER PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
  raw   BLOB NOT NULL
);

-- Full-text search. rowid = messages.id.
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5 (
  subject, sender, recipients, body, files,
  tokenize = 'porter unicode61 remove_diacritics 2',
  prefix = '2 3'
);

CREATE TABLE IF NOT EXISTS contacts (
  addr    TEXT PRIMARY KEY,
  name    TEXT NOT NULL DEFAULT '',
  score   REAL NOT NULL DEFAULT 0,  -- mail you sent them counts much more than mail they sent
  last    INTEGER NOT NULL DEFAULT 0
);

-- Changes to send to the provider (read and star marks), kept until they've gone through.
CREATE TABLE IF NOT EXISTS pending (
  id        INTEGER PRIMARY KEY,
  folder    TEXT NOT NULL,
  uidvalidity INTEGER NOT NULL,
  uid       INTEGER NOT NULL,
  flag      TEXT NOT NULL,
  value     INTEGER NOT NULL,
  tries     INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- The spam filter's starting knowledge, learned from the provider's own spam folder and the inbox
-- (rebuilt any time; your own training is in state.db).
CREATE TABLE IF NOT EXISTS bayes_seed (
  token TEXT PRIMARY KEY,
  spam  INTEGER NOT NULL DEFAULT 0,
  ham   INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`;

const STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS st.msg_state (
  key         TEXT PRIMARY KEY,
  deleted_at  INTEGER,
  archived_at INTEGER,
  spam        INTEGER,               -- your verdict: 1 spam, 0 not spam, NULL none
  updated_at  INTEGER NOT NULL,
  -- enough to recognise the message by eye in a backup, if it's ever needed
  summary     TEXT
);
CREATE TABLE IF NOT EXISTS st.labels (
  id      INTEGER PRIMARY KEY,
  name    TEXT NOT NULL UNIQUE,
  color   TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS st.msg_labels (
  key       TEXT NOT NULL,
  label_id  INTEGER NOT NULL REFERENCES labels (id) ON DELETE CASCADE,
  PRIMARY KEY (key, label_id)
);
CREATE TABLE IF NOT EXISTS st.rules (
  id        INTEGER PRIMARY KEY,
  action    TEXT NOT NULL,           -- spam | notspam | archive | label
  field     TEXT NOT NULL,           -- from | domain | subject | text | to
  value     TEXT NOT NULL,
  label_id  INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS st.bayes_user (
  token TEXT PRIMARY KEY,
  spam  INTEGER NOT NULL DEFAULT 0,
  ham   INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS st.trained (
  key     TEXT PRIMARY KEY,
  spam    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS st.drafts (
  id         TEXT PRIMARY KEY,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS st.image_senders (
  addr  TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS st.clients (
  id         INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER
);
CREATE TABLE IF NOT EXISTS st.pairing_codes (
  code       TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS st.push_subs (
  endpoint   TEXT PRIMARY KEY,
  client_id  INTEGER,
  data       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS st.settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export type DB = DatabaseSync;

export function openDb(dir: string): DB {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'mail.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  db.exec(`ATTACH DATABASE '${join(dir, 'state.db').replaceAll("'", "''")}' AS st`);
  db.exec('PRAGMA st.journal_mode = WAL; PRAGMA st.synchronous = NORMAL;');
  db.exec(MAIL_SCHEMA);
  db.exec(STATE_SCHEMA);
  migrate(db);
  return db;
}

/**
 * Upgrades databases made by earlier versions. Each step is safe to run again.
 * - Several accounts (2026-12-07): folders and messages name their account ('main' for the first
 *   one, whose folders keep their plain paths). Other accounts' folders are stored as
 *   `<account>:<path>` so paths stay unique; `imap_path` is the folder's name at the provider.
 */
function migrate(db: DB): void {
  const cols = (t: string) => new Set((db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name));
  const f = cols('folders');
  if (!f.has('account')) db.exec("ALTER TABLE folders ADD COLUMN account TEXT NOT NULL DEFAULT 'main'");
  if (!f.has('imap_path')) db.exec('ALTER TABLE folders ADD COLUMN imap_path TEXT');
  db.exec('UPDATE folders SET imap_path = path WHERE imap_path IS NULL');
  const m = cols('messages');
  if (!m.has('account')) db.exec("ALTER TABLE messages ADD COLUMN account TEXT NOT NULL DEFAULT 'main'");
  if (!m.has('red_score')) db.exec('ALTER TABLE messages ADD COLUMN red_score INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS messages_account_date ON messages (account, date DESC)');
}

export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function getSetting<T>(db: DB, key: string): T | undefined {
  const row = db.prepare('SELECT value FROM st.settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : undefined;
}

export function setSetting(db: DB, key: string, value: unknown): void {
  db.prepare('INSERT INTO st.settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(
    key,
    JSON.stringify(value),
  );
}

export function getMeta(db: DB, key: string): string | undefined {
  return (db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}

export function setMeta(db: DB, key: string, value: string): void {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
}

/** A consistent copy of state.db (what backups take) while the server runs. */
export function backupState(db: DB, path: string): void {
  db.exec(`VACUUM st INTO '${path.replaceAll("'", "''")}'`);
}
