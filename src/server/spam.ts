// Spam: your rules first, then a filter that learns from what you mark (naive Bayes, Robinson's
// method with Fisher's combining). It starts from the provider's spam folder and your inbox, and
// what you mark counts three times as much.
//
// Whether a message counts as spam (first answer wins):
//   1. you marked it (st.msg_state.spam)
//   2. a rule matched (messages.rule_spam)
//   3. the provider put it in its spam folder
//   4. the filter's score is above SPAM_THRESHOLD (only for inbox mail, and only once it has
//      learned from enough of both kinds)

import type { DB } from './db.ts';
import { tx, getMeta, setMeta } from './db.ts';
import type { Parsed } from './ingest.ts';
import { redFlags } from './redflags.ts';

export const SPAM_THRESHOLD = 0.93;
export const MIN_TRAINING = 40;
const USER_WEIGHT = 3;

export interface Rule {
  id: number;
  action: 'spam' | 'notspam' | 'archive' | 'label';
  field: 'from' | 'domain' | 'subject' | 'text' | 'to';
  value: string;
  labelId: number | null;
  createdAt: number;
}

export function listRules(db: DB): Rule[] {
  return (db.prepare('SELECT * FROM st.rules ORDER BY created_at DESC').all() as Record<string, unknown>[]).map((r) => ({
    id: r.id as number,
    action: r.action as Rule['action'],
    field: r.field as Rule['field'],
    value: r.value as string,
    labelId: (r.label_id as number | null) ?? null,
    createdAt: r.created_at as number,
  }));
}

/** SQL that picks the messages a rule matches (on the `messages` table, alias m). */
export function ruleWhere(rule: Pick<Rule, 'field' | 'value'>): { sql: string; params: string[] } {
  const v = rule.value.trim().toLowerCase();
  switch (rule.field) {
    case 'from':
      return { sql: 'm.from_addr = ?', params: [v] };
    case 'domain': {
      const d = v.replace(/^@/, '');
      return { sql: "(m.from_addr LIKE '%@' || ? OR m.from_addr LIKE '%.' || ?)", params: [d, d] };
    }
    case 'to':
      return { sql: 'instr(lower(m.to_json || m.cc_json), ?) > 0', params: [v] };
    case 'subject':
      return { sql: 'instr(lower(m.subject), ?) > 0', params: [v] };
    case 'text':
      return { sql: 'm.id IN (SELECT rowid FROM search WHERE search MATCH ?)', params: [ftsPhrase(v)] };
  }
}

export function ftsPhrase(s: string): string {
  return `"${s.replaceAll('"', '""')}"`;
}

/** Re-applies every spam rule to every message (after rules change). */
export function applySpamRules(db: DB): void {
  tx(db, () => {
    db.exec('UPDATE messages SET rule_spam = NULL WHERE rule_spam IS NOT NULL');
    // Oldest first, so the newest rule wins where two disagree.
    const rules = listRules(db).filter((r) => r.action === 'spam' || r.action === 'notspam').reverse();
    for (const r of rules) {
      const w = ruleWhere(r);
      db.prepare(`UPDATE messages AS m SET rule_spam = ? WHERE ${w.sql}`).run(r.action === 'spam' ? 1 : 0, ...w.params);
    }
  });
}

/** Applies the archive and label rules to newly arrived messages (ids). */
export function applyFilingRules(db: DB, ids: number[]): void {
  applyFilingRulesWith(db, ids, listRules(db));
}

export function applyFilingRulesWith(db: DB, ids: number[], all: Rule[]): void {
  if (!ids.length) return;
  const rules = all.filter((r) => r.action === 'archive' || r.action === 'label');
  if (!rules.length) return;
  const idList = ids.join(',');
  for (const r of rules) {
    const w = ruleWhere(r);
    const keys = db.prepare(`SELECT DISTINCT m.key FROM messages m WHERE m.id IN (${idList}) AND ${w.sql}`).all(...w.params) as { key: string }[];
    for (const { key } of keys) {
      if (r.action === 'archive') {
        db.prepare(
          `INSERT INTO st.msg_state (key, archived_at, updated_at) VALUES (?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET archived_at = COALESCE(archived_at, excluded.archived_at), updated_at = excluded.updated_at`,
        ).run(key, Date.now(), Date.now());
      } else if (r.labelId) {
        db.prepare('INSERT OR IGNORE INTO st.msg_labels (key, label_id) VALUES (?, ?)').run(key, r.labelId);
      }
    }
  }
}

/** The spam rule verdict for one message, for messages as they arrive. */
export function ruleVerdict(db: DB, id: number): void {
  const rules = listRules(db).filter((r) => r.action === 'spam' || r.action === 'notspam');
  for (const r of rules) {
    const w = ruleWhere(r);
    const hit = db.prepare(`SELECT 1 FROM messages m WHERE m.id = ? AND ${w.sql}`).get(id, ...w.params);
    if (hit) {
      db.prepare('UPDATE messages SET rule_spam = ? WHERE id = ?').run(r.action === 'spam' ? 1 : 0, id);
      return;
    }
  }
}

// ── The learning filter ─────────────────────────────────────────────────────

/** Features of a message: words, the sender and its domain, links and a few shapes. */
export function tokens(p: Pick<Parsed, 'subject' | 'text' | 'from' | 'html'> & { attachments?: unknown[] }): string[] {
  const out = new Set<string>();
  const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}$€£!][\p{L}\p{N}'$€£%!-]{1,24}/gu) ?? [];
  for (const w of words(p.subject)) out.add(`s:${w}`);
  for (const w of words(p.text.slice(0, 20_000))) out.add(w);
  const addr = p.from.addr;
  if (addr) {
    out.add(`f:${addr}`);
    const domain = addr.split('@')[1] ?? '';
    out.add(`d:${domain}`);
    const parts = domain.split('.');
    if (parts.length > 2) out.add(`d:${parts.slice(-2).join('.')}`);
  }
  if (p.from.name) for (const w of words(p.from.name)) out.add(`n:${w}`);
  const links = (p.html ?? p.text).match(/https?:\/\/([^/\s"'<>]+)/gi) ?? [];
  for (const l of links.slice(0, 50)) out.add(`u:${l.replace(/^https?:\/\//i, '').toLowerCase()}`);
  out.add(`links:${Math.min(links.length, 10)}`);
  if (p.html && p.text.length < 200) out.add('shape:html-little-text');
  if (p.subject === p.subject.toUpperCase() && /[A-Z]{4}/.test(p.subject)) out.add('shape:caps-subject');
  for (const f of redFlags(p)) out.add(`flag:${f.id}`);
  return [...out];
}

interface Counts {
  spamDocs: number;
  hamDocs: number;
}

function counts(db: DB): Counts {
  const seed = JSON.parse(getMeta(db, 'bayes_seed_docs') ?? '{"spam":0,"ham":0}') as { spam: number; ham: number };
  const user = db.prepare('SELECT COALESCE(SUM(spam), 0) AS s, COUNT(*) - COALESCE(SUM(spam), 0) AS h FROM st.trained').get() as {
    s: number;
    h: number;
  };
  return { spamDocs: seed.spam + user.s * USER_WEIGHT, hamDocs: seed.ham + user.h * USER_WEIGHT };
}

export function trainingSize(db: DB): { spam: number; ham: number; ready: boolean } {
  const c = counts(db);
  return { spam: c.spamDocs, ham: c.hamDocs, ready: c.spamDocs >= MIN_TRAINING && c.hamDocs >= MIN_TRAINING };
}

/** The filter's spam probability for a message, 0..1, or null when it hasn't learned enough. */
export function score(db: DB, toks: string[]): number | null {
  const c = counts(db);
  if (c.spamDocs < MIN_TRAINING || c.hamDocs < MIN_TRAINING) return null;
  const getSeed = db.prepare('SELECT spam, ham FROM bayes_seed WHERE token = ?');
  const getUser = db.prepare('SELECT spam, ham FROM st.bayes_user WHERE token = ?');
  const probs: number[] = [];
  for (const t of toks) {
    const a = getSeed.get(t) as { spam: number; ham: number } | undefined;
    const b = getUser.get(t) as { spam: number; ham: number } | undefined;
    const spam = (a?.spam ?? 0) + (b?.spam ?? 0) * USER_WEIGHT;
    const ham = (a?.ham ?? 0) + (b?.ham ?? 0) * USER_WEIGHT;
    const n = spam + ham;
    if (n === 0) continue;
    const ps = spam / c.spamDocs;
    const ph = ham / c.hamDocs;
    const p = ps / (ps + ph);
    // Robinson's adjustment: few sightings pull towards 0.5.
    const s = 1;
    const f = (s * 0.5 + n * p) / (s + n);
    probs.push(f);
  }
  if (!probs.length) return null;
  // The most telling 40 features.
  probs.sort((x, y) => Math.abs(y - 0.5) - Math.abs(x - 0.5));
  const top = probs.slice(0, 40).filter((p) => Math.abs(p - 0.5) > 0.1);
  if (!top.length) return 0.5;
  const fisher = (ps: number[]) => {
    let lnSum = 0;
    for (const p of ps) lnSum += Math.log(Math.max(p, 1e-6));
    return invChi2(-2 * lnSum, 2 * ps.length);
  };
  const H = fisher(top);
  const S = fisher(top.map((p) => 1 - p));
  return (1 + H - S) / 2;
}

function invChi2(chi: number, df: number): number {
  const m = chi / 2;
  let sum = Math.exp(-m);
  let term = sum;
  for (let i = 1; i < df / 2; i++) {
    term *= m / i;
    sum += term;
  }
  return Math.min(sum, 1);
}

/** Learns one message as spam or not. Undoes an earlier opposite lesson about the same message. */
export function train(db: DB, key: string, toks: string[], spam: boolean): void {
  const prev = db.prepare('SELECT spam FROM st.trained WHERE key = ?').get(key) as { spam: number } | undefined;
  if (prev && !!prev.spam === spam) return;
  const col = spam ? 'spam' : 'ham';
  const other = spam ? 'ham' : 'spam';
  tx(db, () => {
    const up = db.prepare(`INSERT INTO st.bayes_user (token, ${col}) VALUES (?, 1) ON CONFLICT (token) DO UPDATE SET ${col} = ${col} + 1`);
    const down = db.prepare(`UPDATE st.bayes_user SET ${other} = MAX(${other} - 1, 0) WHERE token = ?`);
    for (const t of toks) {
      up.run(t);
      if (prev) down.run(t);
    }
    db.prepare('INSERT INTO st.trained (key, spam) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET spam = excluded.spam').run(key, spam ? 1 : 0);
    db.exec('DELETE FROM st.bayes_user WHERE spam = 0 AND ham = 0');
  });
}

/** Forgets a lesson (a message marked spam by mistake and then un-marked, say). */
export function untrain(db: DB, key: string, toks: string[]): void {
  const prev = db.prepare('SELECT spam FROM st.trained WHERE key = ?').get(key) as { spam: number } | undefined;
  if (!prev) return;
  const col = prev.spam ? 'spam' : 'ham';
  tx(db, () => {
    const down = db.prepare(`UPDATE st.bayes_user SET ${col} = MAX(${col} - 1, 0) WHERE token = ?`);
    for (const t of toks) down.run(t);
    db.prepare('DELETE FROM st.trained WHERE key = ?').run(key);
    db.exec('DELETE FROM st.bayes_user WHERE spam = 0 AND ham = 0');
  });
}

/** Rebuilds the starting knowledge from the provider's spam folder and read inbox mail. */
export function rebuildSeed(db: DB, samples: { toks: string[]; spam: boolean }[]): void {
  tx(db, () => {
    db.exec('DELETE FROM bayes_seed');
    const spamUp = db.prepare('INSERT INTO bayes_seed (token, spam) VALUES (?, 1) ON CONFLICT (token) DO UPDATE SET spam = spam + 1');
    const hamUp = db.prepare('INSERT INTO bayes_seed (token, ham) VALUES (?, 1) ON CONFLICT (token) DO UPDATE SET ham = ham + 1');
    let s = 0;
    let h = 0;
    for (const x of samples) {
      for (const t of x.toks) (x.spam ? spamUp : hamUp).run(t);
      if (x.spam) s++;
      else h++;
    }
    // Words seen once in one message teach nothing and make the table big.
    db.exec('DELETE FROM bayes_seed WHERE spam + ham < 2');
    setMeta(db, 'bayes_seed_docs', JSON.stringify({ spam: s, ham: h }));
  });
}
