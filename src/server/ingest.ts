// Turns a raw message into rows: the message, its source, its search entry and its contacts.

import PostalMime from 'postal-mime';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { DB } from './db.ts';

export interface Address {
  name: string;
  addr: string;
}

export interface Parsed {
  messageId: string | null;
  inReplyTo: string | null;
  refs: string[];
  date: number;
  from: Address;
  to: Address[];
  cc: Address[];
  replyTo: string | null;
  subject: string;
  text: string;
  html: string | null;
  attachments: { filename: string; mimeType: string; size: number; inline: boolean; contentId: string | null }[];
  unsubscribe: string | null;
}

type PostalAddress = { name?: string; address?: string; group?: PostalAddress[] };

function addresses(list: PostalAddress[] | PostalAddress | undefined): Address[] {
  if (!list) return [];
  const arr = Array.isArray(list) ? list : [list];
  const out: Address[] = [];
  for (const a of arr) {
    if (a.group) out.push(...addresses(a.group));
    else if (a.address || a.name) out.push({ name: (a.name ?? '').trim(), addr: (a.address ?? '').trim().toLowerCase() });
  }
  return out;
}

const ids = (s: string | undefined | null): string[] => (s ? s.match(/<[^<>\s]+>/g) ?? [] : []).map(normId);

function normId(s: string): string {
  return s.trim().replace(/^<|>$/g, '').toLowerCase();
}

/** Plain text from HTML, good enough for search and snippets. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head|title)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h\d|table|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/[ \t ‌​͏]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/** The first words of the message, skipping quoted replies and signatures' noise. */
export function snippetOf(text: string): string {
  const lines = text.split('\n').filter((l) => {
    const t = l.trim();
    return t && !t.startsWith('>') && !/^On .+wrote:$/.test(t);
  });
  return lines.join(' ').replace(/\s+/g, ' ').trim().slice(0, 220);
}

export async function parseMessage(raw: Uint8Array, fallbackDate?: number): Promise<Parsed> {
  const email = await PostalMime.parse(raw, { attachmentEncoding: 'arraybuffer' });
  const header = (name: string) => email.headers.find((h) => h.key === name)?.value ?? null;
  const html = email.html ?? null;
  let text = email.text ?? '';
  if (!text.trim() && html) text = htmlToText(html);
  let date = email.date ? Date.parse(email.date) : NaN;
  if (!Number.isFinite(date)) date = fallbackDate ?? Date.now();
  const from = addresses(email.from as PostalAddress)[0] ?? addresses(email.sender as PostalAddress)[0] ?? { name: '', addr: '' };
  return {
    messageId: email.messageId ? normId(email.messageId) : null,
    inReplyTo: ids(email.inReplyTo)[0] ?? null,
    refs: ids(email.references),
    date,
    from,
    to: addresses(email.to as PostalAddress[]),
    cc: addresses(email.cc as PostalAddress[]),
    replyTo: addresses(email.replyTo as PostalAddress[])[0]?.addr ?? null,
    subject: (email.subject ?? '').replace(/\s+/g, ' ').trim(),
    text,
    html,
    attachments: email.attachments.map((a) => ({
      filename: a.filename ?? 'attachment',
      mimeType: a.mimeType,
      size: (a.content as ArrayBuffer).byteLength,
      inline: a.disposition === 'inline' || (!!a.contentId && a.disposition !== 'attachment'),
      contentId: a.contentId ? normId(a.contentId) : null,
    })),
    unsubscribe: header('list-unsubscribe'),
  };
}

/**
 * A message's lasting identity. The Message-ID header when it has one (the same wherever the
 * message is downloaded from); otherwise a hash of what identifies it by eye.
 */
export function messageKey(p: Pick<Parsed, 'messageId' | 'date' | 'from' | 'subject'>): string {
  if (p.messageId) return `m:${p.messageId}`;
  return 'h:' + createHash('sha1').update(`${p.date}|${p.from.addr}|${p.subject}`).digest('hex').slice(0, 24);
}

/** Conversations: messages share the first id in References (the conversation's first message). */
export function threadOf(p: Pick<Parsed, 'refs' | 'inReplyTo' | 'messageId'>, key: string): string {
  return p.refs[0] ?? p.inReplyTo ?? p.messageId ?? key;
}

export interface Placement {
  /** The account it belongs to ('main' unless there are several). */
  account?: string;
  folder: string;
  uidvalidity: number;
  uid: number;
  emailId?: string | null;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  size: number;
  internalDate?: number;
}

/** Real attachments, not images embedded in the HTML. */
export function realAttachments(p: Parsed): Parsed['attachments'] {
  return p.attachments.filter((a) => !(a.inline && a.contentId && p.html?.includes(`cid:${a.contentId}`)));
}

/** Stores one message. Returns its id, or null when this placement was already stored. */
export function storeMessage(db: DB, raw: Uint8Array, p: Parsed, place: Placement, opts: { self: string; contacts?: boolean }): number | null {
  const exists = db
    .prepare('SELECT id FROM messages WHERE folder = ? AND uidvalidity = ? AND uid = ?')
    .get(place.folder, place.uidvalidity, place.uid);
  if (exists) return null;
  const key = messageKey(p);
  const files = realAttachments(p);
  const res = db
    .prepare(
      `INSERT INTO messages (account, key, folder, uidvalidity, uid, email_id, message_id, in_reply_to, refs, thread, date,
         from_name, from_addr, to_json, cc_json, reply_to, subject, snippet, seen, flagged, answered, attachments,
         size, unsubscribe, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      place.account ?? 'main',
      key,
      place.folder,
      place.uidvalidity,
      place.uid,
      place.emailId ?? null,
      p.messageId,
      p.inReplyTo,
      p.refs.join(' ') || null,
      threadOf(p, key),
      p.date,
      p.from.name,
      p.from.addr,
      JSON.stringify(p.to),
      JSON.stringify(p.cc),
      p.replyTo,
      p.subject,
      snippetOf(p.text),
      place.seen ? 1 : 0,
      place.flagged ? 1 : 0,
      place.answered ? 1 : 0,
      files.length,
      place.size || raw.byteLength,
      p.unsubscribe,
      Date.now(),
    );
  const id = Number(res.lastInsertRowid);
  db.prepare('INSERT INTO sources (id, raw) VALUES (?, ?)').run(id, gzipSync(raw, { level: 6 }));
  const who = (a: Address) => `${a.name} ${a.addr}`;
  db.prepare('INSERT INTO search (rowid, subject, sender, recipients, body, files) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    p.subject,
    who(p.from),
    [...p.to, ...p.cc].map(who).join(' '),
    p.text.slice(0, 200_000),
    files.map((f) => f.filename).join(' '),
  );
  // Contacts: who you write to counts most; who writes to you a little. Not from the spam folder.
  if (opts.contacts === false) return id;
  const fromMe = p.from.addr === opts.self;
  const bump = db.prepare(
    `INSERT INTO contacts (addr, name, score, last) VALUES (?, ?, ?, ?)
     ON CONFLICT (addr) DO UPDATE SET score = score + excluded.score,
       name = CASE WHEN excluded.name != '' AND excluded.last >= last THEN excluded.name ELSE name END,
       last = MAX(last, excluded.last)`,
  );
  if (fromMe) for (const a of [...p.to, ...p.cc]) if (a.addr && a.addr !== opts.self) bump.run(a.addr, a.name, 5, p.date);
  if (!fromMe && p.from.addr) bump.run(p.from.addr, p.from.name, 1, p.date);
  return id;
}

export function readSource(db: DB, id: number): Uint8Array | null {
  const row = db.prepare('SELECT raw FROM sources WHERE id = ?').get(id) as { raw: Uint8Array } | undefined;
  return row ? gunzipSync(row.raw) : null;
}
