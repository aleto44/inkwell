// Reading the mailbox: views, search, one message with its conversation, and what you do to them.

import type { DB } from './db.ts';
import { tx } from './db.ts';
import { parseQuery } from './query.ts';
import { SPAM_THRESHOLD, listRules, ruleWhere, tokens, train, untrain } from './spam.ts';
import { RED_FLAG_SPAM } from './redflags.ts';
import { parseMessage, readSource, realAttachments, type Address, type Parsed } from './ingest.ts';

/**
 * Whether a message counts as spam: you, then rules, then the provider's spam folder, then red
 * flags (redflags.ts), then the learning filter.
 */
export const SPAM_SQL = `(CASE
  WHEN s.spam IS NOT NULL THEN s.spam
  WHEN m.rule_spam IS NOT NULL THEN m.rule_spam
  WHEN f.special = '\\Junk' THEN 1
  WHEN f.special = '\\Inbox' AND m.red_score >= ${RED_FLAG_SPAM} THEN 1
  WHEN f.special = '\\Inbox' AND m.auto_spam >= ${SPAM_THRESHOLD} THEN 1
  ELSE 0 END)`;

const FROM = `messages m
  LEFT JOIN folders f ON f.path = m.folder
  LEFT JOIN st.msg_state s ON s.key = m.key`;

const NOT_DELETED = `s.deleted_at IS NULL AND COALESCE(f.special, '') != '\\Trash'`;

export const VIEWS = ['inbox', 'starred', 'sent', 'archive', 'spam', 'deleted', 'all', 'anywhere'] as const;

/**
 * Why a message is hidden as spam, one view each, so you can check nothing important is caught
 * (the Spam filters page). Each counts only messages for which that reason is the one that applies.
 */
export const SPAM_REASONS = {
  'spam:you': `s.spam = 1`,
  'spam:rules': `s.spam IS NULL AND m.rule_spam = 1`,
  'spam:provider': `s.spam IS NULL AND m.rule_spam IS NULL AND f.special = '\\Junk'`,
  'spam:redflags': `s.spam IS NULL AND m.rule_spam IS NULL AND f.special = '\\Inbox' AND m.red_score >= ${RED_FLAG_SPAM}`,
  'spam:filter': `s.spam IS NULL AND m.rule_spam IS NULL AND f.special = '\\Inbox' AND COALESCE(m.red_score, 0) < ${RED_FLAG_SPAM} AND m.auto_spam >= ${SPAM_THRESHOLD}`,
  // Not hidden: mail the provider called spam that you or a rule rescued.
  'spam:rescued': `f.special = '\\Junk' AND (s.spam = 0 OR (s.spam IS NULL AND m.rule_spam = 0))`,
} as const;

function viewWhere(view: string, db?: DB): { sql: string; params: (string | number)[] } {
  if (view in SPAM_REASONS) return { sql: `${SPAM_REASONS[view as keyof typeof SPAM_REASONS]} AND ${NOT_DELETED}`, params: [] };
  if (view.startsWith('spam:rule:') && db) {
    const rule = listRules(db).find((r) => r.id === Number(view.slice(10)));
    if (!rule) return { sql: '0', params: [] };
    const w = ruleWhere(rule);
    // A spam rule: what it hides. A never-spam rule: what it keeps out of Spam.
    const which = rule.action === 'spam' ? 'm.rule_spam = 1' : 'm.rule_spam = 0';
    return { sql: `s.spam IS NULL AND ${which} AND ${w.sql} AND ${NOT_DELETED}`, params: w.params };
  }
  switch (view) {
    case 'inbox':
      return { sql: `f.special = '\\Inbox' AND ${NOT_DELETED} AND s.archived_at IS NULL AND ${SPAM_SQL} = 0`, params: [] };
    case 'starred':
      return { sql: `m.flagged = 1 AND ${NOT_DELETED} AND ${SPAM_SQL} = 0`, params: [] };
    case 'sent':
      return { sql: `f.special = '\\Sent' AND ${NOT_DELETED}`, params: [] };
    case 'archive':
      return { sql: `(s.archived_at IS NOT NULL OR f.special = '\\Archive') AND ${NOT_DELETED} AND ${SPAM_SQL} = 0`, params: [] };
    case 'spam':
      return { sql: `${SPAM_SQL} = 1 AND ${NOT_DELETED}`, params: [] };
    case 'deleted':
      return { sql: `(s.deleted_at IS NOT NULL OR f.special = '\\Trash')`, params: [] };
    case 'all':
      return { sql: `${NOT_DELETED} AND ${SPAM_SQL} = 0 AND COALESCE(f.special, '') != '\\Drafts'`, params: [] };
    case 'anywhere':
      return { sql: '1', params: [] };
  }
  if (view.startsWith('folder:')) return { sql: `m.folder = ? AND ${NOT_DELETED}`, params: [view.slice(7)] };
  if (view.startsWith('label:')) {
    return {
      sql: `m.key IN (SELECT ml.key FROM st.msg_labels ml WHERE ml.label_id = ?) AND ${NOT_DELETED}`,
      params: [Number(view.slice(6))],
    };
  }
  throw new Error(`no such view: ${view}`);
}

export interface ListItem {
  id: number;
  key: string;
  thread: string;
  date: number;
  from: Address;
  to: Address[];
  subject: string;
  snippet: string;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  attachments: number;
  folder: string;
  account: string;
  spam: boolean;
  deleted: boolean;
  archived: boolean;
  labels: number[];
  /** With a search: the subject and a piece of the body with matches between \u0002 and \u0003. */
  hit?: { subject: string; body: string };
}

export interface ListResult {
  items: ListItem[];
  cursor: string | null;
  total?: number;
}

export function list(db: DB, opts: { view: string; q?: string; cursor?: string | null; limit?: number; account?: string }): ListResult {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const q = opts.q?.trim() ? parseQuery(opts.q) : null;
  let view = opts.view;
  if (q?.view) view = q.view;
  const where: string[] = [];
  const params: (string | number)[] = [];
  const vw = viewWhere(view, db);
  where.push(vw.sql);
  params.push(...vw.params);
  if (opts.account && opts.account !== 'all') {
    where.push('m.account = ?');
    params.push(opts.account);
  }
  if (q) {
    where.push(...q.where);
    params.push(...q.params);
    if (q.label) {
      where.push('m.key IN (SELECT ml.key FROM st.msg_labels ml JOIN st.labels l ON l.id = ml.label_id WHERE lower(l.name) = lower(?))');
      params.push(q.label);
    }
  }
  let from = FROM;
  let extra = '';
  const matchParams: string[] = [];
  if (q?.match) {
    from = `search JOIN ${FROM.replace('messages m', 'messages m ON m.id = search.rowid')}`;
    where.push('search MATCH ?');
    matchParams.push(q.match);
    extra = `, highlight(search, 0, char(2), char(3)) AS hl_subject, snippet(search, 3, char(2), char(3), '…', 18) AS hl_body`;
  }
  if (opts.cursor) {
    const [d, i] = opts.cursor.split(':').map(Number);
    where.push('(m.date < ? OR (m.date = ? AND m.id < ?))');
    params.push(d, d, i);
  }
  const sql = `SELECT m.*, ${SPAM_SQL} AS is_spam, s.deleted_at, s.archived_at,
      (SELECT group_concat(ml.label_id) FROM st.msg_labels ml WHERE ml.key = m.key) AS label_ids ${extra}
    FROM ${from}
    WHERE ${where.join(' AND ')}
    ORDER BY m.date DESC, m.id DESC
    LIMIT ?`;
  // MATCH's parameter comes first in the WHERE list order only if we put it there; keep the order explicit.
  const ordered = orderParams(where, params, matchParams);
  const rows = db.prepare(sql).all(...ordered, limit + 1) as Record<string, unknown>[];
  const more = rows.length > limit;
  const page = (more ? rows.slice(0, limit) : rows).map(toItem);
  const last = page[page.length - 1];
  const out: ListResult = { items: page, cursor: more && last ? `${last.date}:${last.id}` : null };
  // With a search, how many match in all (first page only).
  if (q && !opts.cursor) {
    out.total = more ? (db.prepare(`SELECT COUNT(*) AS n FROM ${from} WHERE ${where.join(' AND ')}`).get(...ordered) as { n: number }).n : page.length;
  }
  return out;
}

/** Puts the MATCH parameter where its `?` is among the WHERE clauses. */
function orderParams(where: string[], params: (string | number)[], matchParams: string[]): (string | number)[] {
  if (!matchParams.length) return params;
  const out: (string | number)[] = [];
  let p = 0;
  for (const w of where) {
    const n = (w.match(/\?/g) ?? []).length;
    if (w === 'search MATCH ?') out.push(matchParams[0]);
    else for (let k = 0; k < n; k++) out.push(params[p++]);
  }
  while (p < params.length) out.push(params[p++]);
  return out;
}

function toItem(r: Record<string, unknown>): ListItem {
  const item: ListItem = {
    id: r.id as number,
    key: r.key as string,
    thread: r.thread as string,
    date: r.date as number,
    from: { name: r.from_name as string, addr: r.from_addr as string },
    to: JSON.parse(r.to_json as string),
    subject: r.subject as string,
    snippet: r.snippet as string,
    seen: !!r.seen,
    flagged: !!r.flagged,
    answered: !!r.answered,
    attachments: r.attachments as number,
    folder: r.folder as string,
    account: (r.account as string) ?? 'main',
    spam: !!r.is_spam,
    deleted: r.deleted_at != null,
    archived: r.archived_at != null,
    labels: r.label_ids ? String(r.label_ids).split(',').map(Number) : [],
  };
  if (r.hl_subject !== undefined) item.hit = { subject: (r.hl_subject as string) ?? '', body: (r.hl_body as string) ?? '' };
  return item;
}

export function counts(db: DB, account = 'all'): Record<string, number> {
  const one = account !== 'all';
  const unread = (view: string) => {
    const w = viewWhere(view);
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${FROM} WHERE ${w.sql} AND m.seen = 0${one ? ' AND m.account = ?' : ''}`).get(...w.params, ...(one ? [account] : [])) as { n: number }).n;
  };
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM messages${one ? ' WHERE account = ?' : ''}`).get(...(one ? [account] : [])) as { n: number }).n;
  return { inbox: unread('inbox'), spam: unread('spam'), total };
}

// ── One message ─────────────────────────────────────────────────────────────

export interface Full extends ListItem {
  cc: Address[];
  replyTo: string | null;
  messageId: string | null;
  refs: string | null;
  text: string;
  hasHtml: boolean;
  files: { index: number; filename: string; mimeType: string; size: number }[];
  unsubscribe: string | null;
  imagesAllowed: boolean;
}

const parsedCache = new Map<number, Parsed>();

export async function parsed(db: DB, id: number): Promise<Parsed | null> {
  const hit = parsedCache.get(id);
  if (hit) return hit;
  const raw = readSource(db, id);
  if (!raw) return null;
  const p = await parseMessage(raw);
  parsedCache.set(id, p);
  if (parsedCache.size > 64) parsedCache.delete(parsedCache.keys().next().value!);
  return p;
}

export function row(db: DB, id: number): ListItem | null {
  const r = db
    .prepare(
      `SELECT m.*, ${SPAM_SQL} AS is_spam, s.deleted_at, s.archived_at,
        (SELECT group_concat(ml.label_id) FROM st.msg_labels ml WHERE ml.key = m.key) AS label_ids
       FROM ${FROM} WHERE m.id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
  return r ? toItem(r) : null;
}

export async function full(db: DB, id: number): Promise<Full | null> {
  const item = row(db, id);
  if (!item) return null;
  const extra = db.prepare('SELECT cc_json, reply_to, message_id, refs, unsubscribe FROM messages WHERE id = ?').get(id) as Record<string, string | null>;
  const p = await parsed(db, id);
  const files = p ? realAttachments(p) : [];
  return {
    ...item,
    cc: JSON.parse(extra.cc_json ?? '[]'),
    replyTo: extra.reply_to,
    messageId: extra.message_id,
    refs: extra.refs,
    text: p?.text ?? '',
    hasHtml: !!p?.html,
    files: files.map((f) => ({ index: p!.attachments.indexOf(f), filename: f.filename, mimeType: f.mimeType, size: f.size })),
    unsubscribe: extra.unsubscribe,
    imagesAllowed: !!db.prepare('SELECT 1 FROM st.image_senders WHERE addr = ? OR addr = ?').get(item.from.addr, '@' + item.from.addr.split('@')[1]),
  };
}

/** The other messages of a conversation, oldest first, one copy of each (not deleted). */
export function thread(db: DB, id: number): ListItem[] {
  const t = db.prepare('SELECT thread FROM messages WHERE id = ?').get(id) as { thread: string } | undefined;
  if (!t) return [];
  const rows = db
    .prepare(
      `SELECT m.*, ${SPAM_SQL} AS is_spam, s.deleted_at, s.archived_at,
        (SELECT group_concat(ml.label_id) FROM st.msg_labels ml WHERE ml.key = m.key) AS label_ids
       FROM ${FROM} WHERE m.thread = ? AND (${NOT_DELETED} OR m.id = ?) ORDER BY m.date, m.id LIMIT 100`,
    )
    .all(t.thread, id) as Record<string, unknown>[];
  const seen = new Set<string>();
  const out: ListItem[] = [];
  for (const r of rows) {
    const it = toItem(r);
    // A message you sent to yourself is in Sent and the inbox: show it once.
    if (seen.has(it.key) && it.id !== id) continue;
    seen.add(it.key);
    out.push(it);
  }
  return out;
}

// ── Actions ─────────────────────────────────────────────────────────────────

export type Action =
  | 'read'
  | 'unread'
  | 'star'
  | 'unstar'
  | 'archive'
  | 'unarchive'
  | 'delete'
  | 'restore'
  | 'spam'
  | 'notspam'
  | 'label'
  | 'unlabel';

export const ACTIONS: Action[] = ['read', 'unread', 'star', 'unstar', 'archive', 'unarchive', 'delete', 'restore', 'spam', 'notspam', 'label', 'unlabel'];

function upsertState(db: DB, key: string, set: Record<string, number | null>, summary: string): void {
  const cols = Object.keys(set);
  db.prepare(
    `INSERT INTO st.msg_state (key, ${cols.join(', ')}, updated_at, summary) VALUES (?, ${cols.map(() => '?').join(', ')}, ?, ?)
     ON CONFLICT (key) DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}, updated_at = excluded.updated_at`,
  ).run(key, ...cols.map((c) => set[c]), Date.now(), summary);
}

/**
 * Applies an action to messages (ids). Read and star marks go to the provider too (queued in
 * `pending`); everything else stays here: deleting only hides the message in Inkwell and notes
 * that you deleted it, the provider keeps it.
 */
export async function act(db: DB, ids: number[], action: Action, labelId?: number): Promise<number> {
  if (!ids.length) return 0;
  const rows = db
    .prepare(`SELECT id, key, folder, uidvalidity, uid, date, from_addr, subject FROM messages WHERE id IN (${ids.map(() => '?').join(',')})`)
    .all(...ids) as { id: number; key: string; folder: string; uidvalidity: number; uid: number; date: number; from_addr: string; subject: string }[];
  const now = Date.now();
  const summary = (r: (typeof rows)[number]) => `${new Date(r.date).toISOString().slice(0, 10)} ${r.from_addr} ${r.subject}`.slice(0, 200);
  // Lessons for the spam filter need the message parsed; do that before the transaction.
  const lessons: { key: string; toks: string[] }[] = [];
  if (action === 'spam' || action === 'notspam') {
    for (const r of rows) {
      const p = await parsed(db, r.id);
      if (p) lessons.push({ key: r.key, toks: tokens(p) });
    }
  }
  tx(db, () => {
    const flag = (name: string, col: string, value: number) => {
      for (const r of rows) {
        // Every copy of the message (Sent and inbox, say) gets the mark.
        const copies = db.prepare(`SELECT id, folder, uidvalidity, uid, ${col} AS v FROM messages WHERE key = ?`).all(r.key) as {
          id: number;
          folder: string;
          uidvalidity: number;
          uid: number;
          v: number;
        }[];
        for (const c of copies) {
          if (c.v === value) continue;
          db.prepare(`UPDATE messages SET ${col} = ? WHERE id = ?`).run(value, c.id);
          db.prepare('DELETE FROM pending WHERE folder = ? AND uidvalidity = ? AND uid = ? AND flag = ?').run(c.folder, c.uidvalidity, c.uid, name);
          db.prepare('INSERT INTO pending (folder, uidvalidity, uid, flag, value, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
            c.folder,
            c.uidvalidity,
            c.uid,
            name,
            value,
            now,
          );
        }
      }
    };
    switch (action) {
      case 'read':
        return flag('\\Seen', 'seen', 1);
      case 'unread':
        return flag('\\Seen', 'seen', 0);
      case 'star':
        return flag('\\Flagged', 'flagged', 1);
      case 'unstar':
        return flag('\\Flagged', 'flagged', 0);
      case 'archive':
        for (const r of rows) upsertState(db, r.key, { archived_at: now }, summary(r));
        return;
      case 'unarchive':
        for (const r of rows) upsertState(db, r.key, { archived_at: null }, summary(r));
        return;
      case 'delete':
        for (const r of rows) upsertState(db, r.key, { deleted_at: now }, summary(r));
        return;
      case 'restore':
        for (const r of rows) upsertState(db, r.key, { deleted_at: null }, summary(r));
        return;
      case 'spam':
        for (const r of rows) upsertState(db, r.key, { spam: 1 }, summary(r));
        return;
      case 'notspam':
        for (const r of rows) upsertState(db, r.key, { spam: 0 }, summary(r));
        return;
      case 'label':
      case 'unlabel':
        if (!labelId) throw new Error('which label?');
        for (const r of rows) {
          if (action === 'label') db.prepare('INSERT OR IGNORE INTO st.msg_labels (key, label_id) VALUES (?, ?)').run(r.key, labelId);
          else db.prepare('DELETE FROM st.msg_labels WHERE key = ? AND label_id = ?').run(r.key, labelId);
        }
        return;
    }
  });
  for (const l of lessons) train(db, l.key, l.toks, action === 'spam');
  return rows.length;
}

export { untrain };

/** Empties the spam view: everything in it is deleted (here only). */
export async function emptyView(db: DB, view: 'spam'): Promise<number> {
  const w = viewWhere(view);
  const ids = (db.prepare(`SELECT m.id FROM ${FROM} WHERE ${w.sql}`).all(...w.params) as { id: number }[]).map((r) => r.id);
  return act(db, ids, 'delete');
}
