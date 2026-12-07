// Importing mail the provider's IMAP can't show. Yahoo's IMAP shows only the newest 10,000 messages
// of each folder, so older mail comes in once from Yahoo's data download (mbox files) or any
// other export: mbox files, folders of .eml files, or a folder holding either.
//
// Imported messages live in folders named `import:<name>` (an inbox file counts as the inbox, a
// sent one as Sent). The sync never removes them, and a message that's also visible over IMAP is
// kept once: the import skips it, and if IMAP brings it later the imported copy is dropped.

import { createReadStream, readdirSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { DB } from './db.ts';
import { tx } from './db.ts';
import { messageKey, parseMessage, storeMessage } from './ingest.ts';
import { applyFilingRules, ruleVerdict } from './spam.ts';

export interface ImportResult {
  read: number;
  added: number;
  skipped: number;
  failed: number;
}

/** Folder for an export file: the inbox and Sent map to those views, anything else keeps its name. */
export function folderFor(name: string): { path: string; name: string; special: string | null } {
  const base = name.replace(/\.(mbox|mbx|eml)$/i, '').replace(/[_-]+/g, ' ').trim();
  const lower = base.toLowerCase();
  if (/^inbox\b/.test(lower)) return { path: 'import:Inbox', name: 'Inbox (imported)', special: '\\Inbox' };
  if (/^(sent|sent items|sent mail)\b/.test(lower)) return { path: 'import:Sent', name: 'Sent (imported)', special: '\\Sent' };
  if (/^(bulk|spam|junk)\b/.test(lower)) return { path: 'import:Bulk', name: 'Spam (imported)', special: '\\Junk' };
  if (/^(trash|deleted)/.test(lower)) return { path: 'import:Trash', name: 'Trash (imported)', special: '\\Trash' };
  if (/^(draft)/.test(lower)) return { path: 'import:Draft', name: 'Drafts (imported)', special: '\\Drafts' };
  if (/^archive\b/.test(lower)) return { path: 'import:Archive', name: 'Archive (imported)', special: '\\Archive' };
  return { path: `import:${base}`, name: base, special: null };
}

/** Each message of an mbox file (streamed, so a file of many GB is fine). */
export async function* readMbox(path: string): AsyncGenerator<Buffer> {
  // latin1 maps bytes to characters one to one, so messages come back byte for byte.
  const lines = createInterface({ input: createReadStream(path, { encoding: 'latin1' }), crlfDelay: Infinity });
  let cur: string[] | null = null;
  let blank = true;
  for await (const line of lines) {
    if (line.startsWith('From ') && blank) {
      if (cur?.length) yield Buffer.from(cur.join('\r\n') + '\r\n', 'latin1');
      cur = [];
      blank = false;
      continue;
    }
    blank = line === '';
    if (cur) cur.push(/^>+From /.test(line) ? line.slice(1) : line);
  }
  if (cur?.length) yield Buffer.from(cur.join('\r\n') + '\r\n', 'latin1');
}

async function* readEml(path: string): AsyncGenerator<Buffer> {
  const { readFile } = await import('node:fs/promises');
  yield await readFile(path);
}

/** The files to import from a path: one mbox/eml file, or every one in a folder (one level deep per folder). */
export function sources(path: string): { file: string; kind: 'mbox' | 'eml'; folder: string }[] {
  const st = statSync(path);
  if (st.isFile()) {
    const kind = extname(path).toLowerCase() === '.eml' ? 'eml' : 'mbox';
    return [{ file: path, kind, folder: basename(path) }];
  }
  const out: { file: string; kind: 'mbox' | 'eml'; folder: string }[] = [];
  for (const e of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(path, e.name);
    if (e.isDirectory()) {
      // A folder of .eml files (or a folder holding an mbox) is one mail folder.
      for (const s of sources(full)) out.push({ ...s, folder: s.kind === 'eml' ? e.name : s.folder });
    } else if (/\.(mbox|mbx)$/i.test(e.name) || (!extname(e.name) && !e.name.startsWith('.'))) out.push({ file: full, kind: 'mbox', folder: e.name });
    else if (/\.eml$/i.test(e.name)) out.push({ file: full, kind: 'eml', folder: basename(path) });
  }
  return out;
}

export async function importPath(db: DB, path: string, opts: { self: string; dryRun?: boolean; log?: (m: string) => void }): Promise<ImportResult> {
  const log = opts.log ?? console.log;
  const total: ImportResult = { read: 0, added: 0, skipped: 0, failed: 0 };
  const exists = db.prepare('SELECT 1 FROM messages WHERE key = ? LIMIT 1');
  for (const src of sources(path)) {
    const f = folderFor(src.folder);
    if (!opts.dryRun) {
      db.prepare('INSERT OR IGNORE INTO folders (path, name, special, uidvalidity, seen_on_server) VALUES (?, ?, ?, 0, 1)').run(f.path, f.name, f.special);
    }
    let uid = (db.prepare('SELECT COALESCE(MAX(uid), 0) AS u FROM messages WHERE folder = ?').get(f.path) as { u: number }).u;
    const r: ImportResult = { read: 0, added: 0, skipped: 0, failed: 0 };
    let batch: number[] = [];
    const flush = () => {
      if (batch.length) applyFilingRules(db, batch);
      batch = [];
    };
    for await (const raw of src.kind === 'eml' ? readEml(src.file) : readMbox(src.file)) {
      r.read++;
      let p;
      try {
        p = await parseMessage(raw);
      } catch {
        r.failed++;
        continue;
      }
      if (exists.get(messageKey(p))) {
        r.skipped++;
        continue;
      }
      if (opts.dryRun) {
        r.added++;
        continue;
      }
      // Yahoo's export marks read mail with a Status/X-Status header; mbox files from elsewhere too.
      const head = raw.subarray(0, Math.min(raw.length, 16_384)).toString('latin1');
      const status = head.match(/^X?-?Status:\s*(\S*)/im)?.[1] ?? '';
      const id = tx(db, () => {
        const id = storeMessage(db, raw, p, {
          folder: f.path,
          uidvalidity: 0,
          uid: ++uid,
          seen: /R/.test(status) || f.special === '\\Sent',
          flagged: /F/.test(status),
          answered: /A/.test(status),
          size: raw.length,
        }, { self: opts.self, contacts: f.special !== '\\Junk' });
        if (id != null) ruleVerdict(db, id);
        return id;
      });
      if (id != null) {
        r.added++;
        batch.push(id);
        if (batch.length >= 500) flush();
      }
      if (r.read % 1000 === 0) log(`  ${src.folder}: ${r.read.toLocaleString()} read, ${r.added.toLocaleString()} new`);
    }
    flush();
    if (!opts.dryRun) {
      db.prepare('UPDATE folders SET local_count = (SELECT COUNT(*) FROM messages WHERE folder = ?), server_count = 0, last_sync = ? WHERE path = ?').run(f.path, Date.now(), f.path);
    }
    log(`${src.folder} -> ${f.name}: ${r.read.toLocaleString()} read, ${r.added.toLocaleString()} new, ${r.skipped.toLocaleString()} already here${r.failed ? `, ${r.failed} unreadable` : ''}`);
    for (const k of Object.keys(total) as (keyof ImportResult)[]) total[k] += r[k];
  }
  return total;
}
