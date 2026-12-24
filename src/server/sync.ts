// Keeps the local copy in step with the provider, over one IMAP connection.
//
// Each round: send queued read/star marks, then for every folder download the messages we don't
// have (newest first, at most BATCH_LIMIT per folder per round so new mail never waits long behind
// a big first download), drop the ones the provider no longer has, and refresh read/star marks.
// Between rounds it waits on the inbox with IDLE. Some providers (Yahoo) announce new mail minutes
// late, so the app can also ask for a look right away (checkNow).
//
// Deleting in Inkwell never deletes at the provider (see mailbox.ts). If a message disappears from
// the provider (deleted in another app, or its spam folder emptied), the copy here goes too:
// the provider is the record, this is a copy of it. But providers have bad moments, so a surprising answer (fewer
// messages than the folder says it has, a folder missing from the list) has to be repeated before anything goes.

import { ImapFlow, type ListResponse } from 'imapflow';
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import type { DB } from './db.ts';
import { getMeta, getSetting, setMeta, tx } from './db.ts';
import { parseMessage, readSource, storeMessage } from './ingest.ts';
import { applyFilingRules, rebuildSeed, ruleVerdict, score, tokens, SPAM_THRESHOLD } from './spam.ts';
import { RED_FLAGS_VERSION, RED_FLAG_SPAM, redFlagScore, redFlags } from './redflags.ts';
import { SPAM_SQL } from './mailbox.ts';

export interface Account {
  address: string;
  name: string;
  imapHost: string;
  smtpHost: string;
  password: string;
}

export function readAccount(path: string): Account | null {
  if (!existsSync(path)) return null;
  const env: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) env[line.slice(0, i).trim()] = line.slice(i + 1).replace(/\r$/, '');
  }
  if (!env.INKWELL_ADDRESS || !env.INKWELL_PASSWORD || !env.INKWELL_IMAP_HOST) return null;
  return {
    address: env.INKWELL_ADDRESS.toLowerCase(),
    name: env.INKWELL_NAME ?? '',
    imapHost: env.INKWELL_IMAP_HOST,
    smtpHost: env.INKWELL_SMTP_HOST ?? env.INKWELL_IMAP_HOST.replace(/^imap\./, 'smtp.'),
    password: env.INKWELL_PASSWORD,
  };
}

export interface FolderStatus {
  path: string;
  name: string;
  special: string | null;
  server: number;
  local: number;
}

export interface SyncStatus {
  state: 'no-account' | 'connecting' | 'syncing' | 'idle' | 'error';
  address: string | null;
  error: string | null;
  lastRound: number | null;
  /** While downloading: how many of how many. */
  progress: { done: number; total: number; folder: string | null } | null;
}

/**
 * Yahoo's IMAP shows only the newest 10,000 messages of a folder. When a folder is that full, a
 * message older than the oldest one shown has slid out of view, not been deleted: keep it.
 */
export const IMAP_WINDOW = 10_000;

/** Messages we have that the provider no longer shows and that weren't just pushed out of its window. */
export function goneUids(local: Iterable<number>, serverUids: number[], window = IMAP_WINDOW): number[] {
  const server = new Set(serverUids);
  let min = Infinity;
  for (const u of serverUids) if (u < min) min = u;
  const full = serverUids.length >= window;
  return [...local].filter((u) => !server.has(u) && !(full && u < min));
}

const BATCH_LIMIT = 400;
const FETCH_CHUNK = 25;
const FULL_ROUND_MS = 10 * 60_000;
const IDLE_MS = 4 * 60_000;
/** After an error, wait at least this long before signing in again, however often someone asks. */
const MIN_RETRY_MS = 15_000;
/** A connection that worked this long and then dropped is just reconnected (Yahoo drops them hourly). */
const STEADY_MS = 60_000;
/** A folder's copy goes when this many rounds in a row, over at least this long, didn't list the folder. */
const MISSING_ROUNDS = 3;
const MISSING_MS = 10 * 60_000;
/** A message that a doubtful answer didn't have goes when another one, at least this much later, doesn't have it either. */
const DOUBT_MS = 3 * 60_000;
/** A read or star mark is given up after this many refusals (and not within a day), or this many dropped connections. */
const MARK_TRIES = 10;
const MARK_GIVE_UP_MS = 24 * 3600_000;
/** After this many refusals in a row, the rest of the marks wait for the next round. */
const MAX_REFUSALS = 5;
const ORDER = ['\\Inbox', '\\Sent', null, '\\Archive', '\\Drafts', '\\Junk', '\\Trash'];

/** Per-account choices, kept in state.db (`settings` key `account:<id>`), changed in the app. */
export interface AccountSettings {
  /** Only keep mail from the last N days (older mail isn't downloaded, and leaves as it ages). null = everything. */
  keepDays: number | null;
  /** New-mail notifications for this account. */
  notify: boolean;
  /** 'all' folders, or only the standard ones (inbox, sent, spam, trash, drafts, archive). */
  folders: 'all' | 'standard';
}

export function accountSettings(db: DB, id: string): AccountSettings {
  const main = id === 'main';
  const defaults: AccountSettings = main ? { keepDays: null, notify: true, folders: 'all' } : { keepDays: 30, notify: false, folders: 'standard' };
  return { ...defaults, ...(getSetting<Partial<AccountSettings>>(db, `account:${id}`) ?? {}) };
}

/** Folders that only repeat mail from other folders (Gmail's All Mail, Starred, Important). */
const SKIP_SPECIAL = new Set(['\\All', '\\Flagged', '\\Important']);
const STANDARD = new Set(['\\Inbox', '\\Sent', '\\Junk', '\\Trash', '\\Drafts', '\\Archive']);

export interface SyncerOptions {
  /** 'main' for the first account; others are named by their file in secrets/accounts/. */
  accountId?: string;
  accountFile: string;
  /** Called with ids of messages that just arrived in the inbox (after the first download). */
  onNewMail?: (ids: number[], accountId: string) => void;
  log?: (msg: string) => void;
  /** Where to write the sync state for monitoring (server-watch reads it). */
  statusFile?: string;
  /** For tests: connect somewhere other than port 993 with TLS. */
  connect?: { port?: number; secure?: boolean; tlsRejectUnauthorized?: boolean; disableAutoIdle?: boolean };
  /** For tests: shorter waits. */
  timing?: { steadyMs?: number; missingMs?: number; doubtMs?: number; giveUpMs?: number };
}

export class Syncer {
  status: SyncStatus = { state: 'no-account', address: null, error: null, lastRound: null, progress: null };
  private db: DB;
  private opts: SyncerOptions;
  private client: ImapFlow | null = null;
  private wakeUp: (() => void) | null = null;
  private stopped = false;
  /** wake() was called since the last round started: don't wait before the next one. */
  private woken = false;
  /** checkNow() calls waiting for the inbox to be looked at. */
  private asked: (() => void)[] = [];
  private accountStamp = '';
  private lastFull = 0;
  private rounds = 0;
  /** Per folder: the messages a round didn't find, in an answer that needs a second opinion, and since when. */
  private doubts = new Map<string, { round: number; uids: Map<number, number> }>();
  /** The inbox as the last round left it, to notice mail that came in since. */
  private inboxSeen = '';
  private log: (msg: string) => void;
  readonly id: string;

  constructor(db: DB, opts: SyncerOptions) {
    this.db = db;
    this.opts = opts;
    this.id = opts.accountId ?? 'main';
    const tag = this.id === 'main' ? 'sync' : `sync ${this.id}`;
    this.log = opts.log ?? ((m) => console.log(`[${tag}] ${m}`));
  }

  /** A folder's path here: the provider's for the main account, `<account>:<path>` for others. */
  private local(imapPath: string): string {
    return this.id === 'main' ? imapPath : `${this.id}:${imapPath}`;
  }

  /** Meta keys of this account (the main one keeps the unprefixed keys it always had). */
  private mk(name: string): string {
    return this.id === 'main' ? name : `${this.id}:${name}`;
  }

  settings(): AccountSettings {
    return accountSettings(this.db, this.id);
  }

  account(): Account | null {
    return readAccount(this.opts.accountFile);
  }

  private stamp(): string {
    try {
      const s = statSync(this.opts.accountFile);
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return '';
    }
  }

  /** {state, error, lastRound, errorSince} for monitoring; written atomically. */
  private errorSince: number | null = null;
  private writeStatus(): void {
    if (!this.opts.statusFile) return;
    if (this.status.state === 'error') this.errorSince ??= Date.now();
    else this.errorSince = null;
    const body = JSON.stringify({ state: this.status.state, error: this.status.error, lastRound: this.status.lastRound, errorSince: this.errorSince, at: Date.now() });
    try {
      writeFileSync(this.opts.statusFile + '.tmp', body);
      renameSync(this.opts.statusFile + '.tmp', this.opts.statusFile);
    } catch {
      /* monitoring only */
    }
  }

  /** Ends the wait between rounds (new marks to send, "sync now", a sent message). */
  wake(): void {
    this.woken = true;
    this.wakeUp?.();
  }

  /** Looks for new mail right away, also in the middle of a round; done when any new inbox mail is here. */
  checkNow(): Promise<void> {
    return new Promise((resolve) => {
      this.asked.push(resolve);
      this.wake();
    });
  }

  stop(): void {
    this.stopped = true;
    this.wake();
    this.client?.close();
  }

  async run(): Promise<void> {
    let backoff = 15_000;
    while (!this.stopped) {
      const acct = this.account();
      this.accountStamp = this.stamp();
      if (!acct) {
        this.status = { ...this.status, state: 'no-account', address: null, error: null };
        this.writeStatus();
        await this.sleep(5_000);
        continue;
      }
      this.status = { ...this.status, state: 'connecting', address: acct.address };
      const started = Date.now();
      try {
        await this.session(acct);
        backoff = 15_000;
      } catch (e) {
        const msg = (e as Error & { responseText?: string; authenticationFailed?: boolean }).authenticationFailed
          ? 'The provider refused the password. Run inkwell-mail-login again with a new app password.'
          : ((e as { responseText?: string }).responseText ?? (e as Error).message);
        if (this.stopped) break;
        if (Date.now() - started > (this.opts.timing?.steadyMs ?? STEADY_MS)) {
          this.log(`connection dropped (${msg}); reconnecting`);
          backoff = 15_000;
          await this.sleep(1_000);
          continue;
        }
        this.log(`error: ${msg}`);
        this.status = { ...this.status, state: 'error', error: msg, progress: null };
        setMeta(this.db, this.mk('last_error'), JSON.stringify({ at: Date.now(), message: msg }));
        this.writeStatus();
        const earliest = Date.now() + MIN_RETRY_MS;
        await this.sleep(backoff);
        while (!this.stopped && Date.now() < earliest) await this.sleep(earliest - Date.now());
        backoff = Math.min(backoff * 2, 5 * 60_000);
      } finally {
        this.client?.close();
        this.client = null;
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.wakeUp = done;
    });
  }

  private marksFailed = false;
  /** Per mark sent on its own: how often the connection dropped on it. */
  private hangUps = new Map<string, number>();
  private async sendMarks(client: ImapFlow): Promise<void> {
    try {
      await this.pushPending(client);
    } catch (e) {
      this.marksFailed = true;
      throw e;
    }
  }

  private async session(acct: Account): Promise<void> {
    const c = this.opts.connect ?? {};
    const client = new ImapFlow({
      host: acct.imapHost,
      port: c.port ?? 993,
      secure: c.secure ?? true,
      tls: c.tlsRejectUnauthorized === false ? { rejectUnauthorized: false } : undefined,
      auth: { user: acct.address, pass: acct.password },
      logger: false,
      maxIdleTime: 5 * 60_000,
      autoIdleDelay: 1000,
      disableAutoIdle: c.disableAutoIdle,
    });
    this.client = client;
    client.on('error', (e: Error) => this.log(`connection: ${e.message}`));
    await client.connect();
    this.log(`connected to ${acct.imapHost} as ${acct.address}`);
    this.status = { ...this.status, state: 'syncing', error: null };

    while (!this.stopped && client.usable) {
      if (this.stamp() !== this.accountStamp) {
        this.log('account changed; reconnecting');
        return;
      }
      const full = Date.now() - this.lastFull > FULL_ROUND_MS;
      this.status = { ...this.status, state: 'syncing' };
      this.woken = false;
      // After a drop while sending marks, new mail goes first: it mustn't wait for a mark that ends every connection.
      const marksLast = this.marksFailed;
      this.marksFailed = false;
      if (!marksLast) await this.sendMarks(client);
      const more = await this.round(client, acct, full);
      if (full) this.lastFull = Date.now();
      this.status = { ...this.status, state: 'idle', lastRound: Date.now(), progress: null, error: null };
      setMeta(this.db, this.mk('last_round'), String(Date.now()));
      this.writeStatus();
      if (marksLast) await this.sendMarks(client);
      if (more) continue;
      await this.maintainRedFlags();
      if (this.id === 'main') await this.maintainFilter();
      await this.idle(client);
    }
  }

  /**
   * Waits on the inbox until something changes there, we're woken, or IDLE_MS passes. The inbox
   * stays selected with no lock held, so imapflow starts IDLE by itself (it won't while a lock is
   * held) and reports new mail as `exists`.
   */
  private async idle(client: ImapFlow): Promise<void> {
    const lock = await client.getMailboxLock('INBOX');
    const mb = client.mailbox;
    lock.release();
    // Mail that arrived while the round was busy with other folders.
    if (mb && `${mb.uidNext}:${mb.exists}` !== this.inboxSeen) return;
    const onChange = () => this.wake();
    client.on('exists', onChange);
    client.on('flags', onChange);
    client.on('expunge', onChange);
    client.on('close', onChange);
    try {
      if (!this.woken) await this.sleep(IDLE_MS);
    } finally {
      client.off('exists', onChange);
      client.off('flags', onChange);
      client.off('expunge', onChange);
      client.off('close', onChange);
    }
  }

  private async folders(client: ImapFlow): Promise<ListResponse[]> {
    const special = (f: ListResponse) => (f.path.toUpperCase() === 'INBOX' ? '\\Inbox' : (f.specialUse ?? null));
    const standardOnly = this.settings().folders === 'standard';
    const all = await client.list();
    // Every mailbox has an inbox, so this isn't the whole list.
    if (!all.some((f) => f.path.toUpperCase() === 'INBOX')) throw new Error("the provider's list of folders came without the inbox");
    const list = all.filter((f) => {
      if (f.flags.has('\\Noselect') || f.flags.has('\\NonExistent')) return false;
      const sp = special(f);
      if (sp && SKIP_SPECIAL.has(sp)) return false;
      if (/^\[Gmail\]\/(Important|Starred|All Mail)$/i.test(f.path)) return false;
      return !standardOnly || (sp != null && STANDARD.has(sp));
    });
    tx(this.db, () => {
      this.db.prepare("UPDATE folders SET seen_on_server = 0 WHERE account = ? AND path NOT LIKE 'import:%'").run(this.id);
      for (const f of list) {
        this.db.prepare('DELETE FROM meta WHERE key = ?').run(this.mk(`missing:${f.path}`));
        this.db
          .prepare(
            `INSERT INTO folders (path, account, imap_path, name, special, seen_on_server) VALUES (?, ?, ?, ?, ?, 1)
             ON CONFLICT (path) DO UPDATE SET name = excluded.name, special = excluded.special, seen_on_server = 1`,
          )
          .run(this.local(f.path), this.id, f.path, f.path.toUpperCase() === 'INBOX' ? 'Inbox' : f.name, special(f));
      }
      // A folder that's no longer synced: its messages go too. One that's gone at the provider as well, once it has
      // stayed away for a while (counted in the database, so restarts don't matter).
      const gone = this.db.prepare('SELECT path, imap_path, special FROM folders WHERE account = ? AND seen_on_server = 0').all(this.id) as {
        path: string;
        imap_path: string;
        special: string | null;
      }[];
      for (const g of gone) {
        const key = this.mk(`missing:${g.imap_path}`);
        const unwanted = standardOnly && !STANDARD.has(g.special ?? '') && all.some((f) => f.path === g.imap_path);
        if (!unwanted) {
          const before = JSON.parse(getMeta(this.db, key) ?? 'null') as { since: number; rounds: number } | null;
          const missing = { since: before?.since ?? Date.now(), rounds: (before?.rounds ?? 0) + 1 };
          if (missing.rounds < MISSING_ROUNDS || Date.now() - missing.since < (this.opts.timing?.missingMs ?? MISSING_MS)) {
            if (!before) this.log(`${g.imap_path}: not in the provider's list of folders; keeping it for now`);
            setMeta(this.db, key, JSON.stringify(missing));
            continue;
          }
          this.log(`${g.imap_path}: gone at the provider`);
        }
        this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
        this.removeWhere('folder = ?', [g.path]);
        this.db.prepare('DELETE FROM folders WHERE path = ?').run(g.path);
        this.db.prepare('DELETE FROM pending WHERE folder = ?').run(g.path);
      }
    });
    return list.sort((a, b) => ORDER.indexOf(special(a)) - ORDER.indexOf(special(b)) || a.path.localeCompare(b.path));
  }

  private removeWhere(where: string, params: (string | number)[]): number {
    const ids = this.db.prepare(`SELECT id FROM messages WHERE ${where}`).all(...params) as { id: number }[];
    for (const { id } of ids) {
      this.db.prepare('DELETE FROM search WHERE rowid = ?').run(id);
      this.db.prepare('DELETE FROM messages WHERE id = ?').run(id);
    }
    return ids.length;
  }

  /**
   * Which of these messages an earlier round didn't find either, long enough ago: two rounds can be a second apart (pulling
   * down twice, a connection that dropped), and then it's the same bad moment. The others are remembered for the next one.
   */
  private stillGone(path: string, uids: number[]): number[] {
    const before = this.doubts.get(path);
    if (before?.round === this.rounds) return [];
    const now = Date.now();
    const since = new Map(uids.map((u) => [u, before?.uids.get(u) ?? now]));
    const again = uids.filter((u) => before?.uids.has(u) && now - since.get(u)! >= (this.opts.timing?.doubtMs ?? DOUBT_MS));
    this.doubts.set(path, { round: this.rounds, uids: since });
    return again;
  }

  /** One pass over every folder. True when there's more to download. */
  private async round(client: ImapFlow, acct: Account, full: boolean): Promise<boolean> {
    this.rounds++;
    let folders = await this.folders(client);
    // Someone asked for new mail: only the inbox and spam, to go easy on the provider.
    if (this.asked.length && !full && getMeta(this.db, this.mk('first_download_done')) === '1') {
      folders = folders.filter((f) => f.path.toUpperCase() === 'INBOX' || f.specialUse === '\\Junk');
    }
    let more = false;
    let totalMissing = 0;
    let totalDone = 0;
    const missingBy = new Map<string, number>();
    for (const f of folders) {
      const r = await this.syncFolder(client, acct, f.path, full || f.path.toUpperCase() === 'INBOX', (done, missing) => {
        missingBy.set(f.path, missing);
        totalMissing = [...missingBy.values()].reduce((a, b) => a + b, 0);
        this.status.progress = { done: totalDone + done, total: totalDone + totalMissing, folder: f.path };
      });
      totalDone += r.added;
      missingBy.set(f.path, r.remaining);
      if (r.remaining > 0) more = true;
      // Someone's waiting for new mail: the inbox goes before the remaining folders.
      const inbox = this.asked.length ? folders.find((x) => x.path.toUpperCase() === 'INBOX') : undefined;
      if (inbox) totalDone += (await this.syncFolder(client, acct, inbox.path, false, () => {})).added;
    }
    if (!more && getMeta(this.db, this.mk('first_download_done')) !== '1') {
      setMeta(this.db, this.mk('first_download_done'), '1');
      this.log('first download finished');
    }
    return more;
  }

  private async syncFolder(
    client: ImapFlow,
    acct: Account,
    path: string,
    refreshFlags: boolean,
    progress: (done: number, missing: number) => void,
  ): Promise<{ added: number; remaining: number }> {
    const imapPath = path;
    path = this.local(imapPath);
    const keepDays = this.settings().keepDays;
    const wasOpen = !!client.mailbox && client.mailbox.path === imapPath;
    const lock = await client.getMailboxLock(imapPath, { readOnly: false });
    let asked: (() => void)[] = [];
    try {
      if (imapPath.toUpperCase() === 'INBOX') {
        asked = this.asked.splice(0);
        // Already open from waiting on it: select it again for a fresh view.
        if (wasOpen) await client.mailboxOpen(imapPath);
      }
      const mb = client.mailbox;
      if (!mb) return { added: 0, remaining: 0 };
      const uidvalidity = Number(mb.uidValidity);
      const stored = this.db.prepare('SELECT uidvalidity, special FROM folders WHERE path = ?').get(path) as
        | { uidvalidity: number | null; special: string | null }
        | undefined;
      const isInbox = stored?.special === '\\Inbox';
      if (isInbox) this.inboxSeen = `${mb.uidNext}:${mb.exists}`;
      // With "keep the last N days", only those are asked for; older ones here leave below.
      const since = keepDays ? new Date(Date.now() - keepDays * 86_400_000) : null;
      let found: number[] | false | undefined = [];
      try {
        // `strict`: an answer that was cut short or can't be read is an error, not a shorter list. Not for the last days:
        // there, nothing found is normal, and some servers say that by leaving the list out.
        if (mb.exists) found = await client.search(since ? { since } : { all: true }, { uid: true, strict: !since });
      } catch (e) {
        if ((e as { code?: string }).code !== 'InvalidSearchResponse') throw e;
        found = false;
      }
      // Refused ("try again later"), unreadable, or no messages in a folder that has some: that isn't an empty folder,
      // so nothing here may be deleted for it. Without the inbox the round has failed; another folder waits for the next.
      if (!found || (!found.length && !since && mb.exists)) {
        const problem = `${imapPath}: the provider didn't say which messages it has`;
        if (imapPath.toUpperCase() === 'INBOX') throw new Error(problem);
        this.log(`${problem}; skipping it this round`);
        return { added: 0, remaining: 0 };
      }
      const serverUids = found;
      if (stored?.uidvalidity != null && stored.uidvalidity !== uidvalidity) {
        // The provider renumbered the folder: its old copies can't be matched any more.
        const old = (this.db.prepare('SELECT uid FROM messages WHERE folder = ? AND uidvalidity != ?').all(path, uidvalidity) as { uid: number }[]).map((r) => r.uid);
        if (!serverUids.length && this.stillGone(path, old).length < old.length) return { added: 0, remaining: 0 };
        this.log(`${path}: UIDVALIDITY changed; downloading it again`);
        tx(this.db, () => this.removeWhere('folder = ? AND uidvalidity != ?', [path, uidvalidity]));
      }
      const local = new Set(
        (this.db.prepare('SELECT uid FROM messages WHERE folder = ? AND uidvalidity = ?').all(path, uidvalidity) as { uid: number }[]).map((r) => r.uid),
      );
      let gone = goneUids(local, serverUids, since ? Infinity : IMAP_WINDOW);
      // As many as the folder says it has: that's all of them. Otherwise (fewer, or suddenly none, or only the last
      // days were asked for, which can't be counted) a message goes when a second round in a row doesn't find it.
      if (!since && mb.exists && serverUids.length >= mb.exists) this.doubts.delete(path);
      else gone = this.stillGone(path, gone);
      if (gone.length) {
        tx(this.db, () => {
          for (const uid of gone) this.removeWhere('folder = ? AND uidvalidity = ? AND uid = ?', [path, uidvalidity, uid]);
        });
        this.log(`${imapPath}: ${gone.length} ${since ? `removed at the provider or older than ${keepDays} days` : 'removed at the provider'}`);
        for (const uid of gone) local.delete(uid);
      }
      const missing = serverUids.filter((u) => !local.has(u)).sort((a, b) => b - a);
      const take = missing.slice(0, BATCH_LIMIT);
      let added = 0;
      const newInbox: number[] = [];
      const firstDone = getMeta(this.db, this.mk('first_download_done')) === '1' || getMeta(this.db, `done:${path}`) === '1';
      for (let i = 0; i < take.length; i += FETCH_CHUNK) {
        const chunk = take.slice(i, i + FETCH_CHUNK);
        const fetched: { uid: number; raw: Buffer; flags: Set<string>; emailId?: string; size: number; date?: number }[] = [];
        for await (const msg of client.fetch(chunk.join(','), { uid: true, flags: true, emailId: true, internalDate: true, size: true, source: true }, { uid: true })) {
          if (!msg.source) continue;
          fetched.push({
            uid: msg.uid,
            raw: msg.source,
            flags: msg.flags ?? new Set(),
            emailId: msg.emailId,
            size: msg.size ?? msg.source.length,
            date: msg.internalDate ? new Date(msg.internalDate).getTime() : undefined,
          });
        }
        const chunkIds: number[] = [];
        for (const m of fetched) {
          let parsed;
          try {
            parsed = await parseMessage(m.raw, m.date);
          } catch (e) {
            this.log(`${path} uid ${m.uid}: can't read it (${(e as Error).message}); storing it bare`);
            parsed = await parseMessage(Buffer.from(`Subject: (unreadable message)\r\n\r\n`), m.date);
          }
          const id = tx(this.db, () => {
            const id = storeMessage(this.db, m.raw, parsed, {
              account: this.id,
              folder: path,
              uidvalidity,
              uid: m.uid,
              emailId: m.emailId,
              seen: m.flags.has('\\Seen'),
              flagged: m.flags.has('\\Flagged'),
              answered: m.flags.has('\\Answered'),
              size: m.size,
            }, { self: acct.address, contacts: stored?.special !== '\\Junk' });
            if (id != null) {
              ruleVerdict(this.db, id);
              const key = (this.db.prepare('SELECT key FROM messages WHERE id = ?').get(id) as { key: string }).key;
              this.removeWhere("key = ? AND folder LIKE 'import:%'", [key]);
            }
            return id;
          });
          if (id == null) continue;
          added++;
          chunkIds.push(id);
          if (isInbox) {
            const s = score(this.db, tokens(parsed));
            this.db.prepare('UPDATE messages SET auto_spam = ?, red_score = ? WHERE id = ?').run(s, redFlagScore(redFlags(parsed)), id);
            newInbox.push(id);
          }
        }
        applyFilingRules(this.db, chunkIds);
        progress(added, missing.length - added);
      }
      if (isInbox && firstDone && newInbox.length) this.notify(newInbox);
      for (const done of asked.splice(0)) done();
      if (refreshFlags && local.size) await this.refreshFlags(client, path, uidvalidity, since ? `${Math.min(...local)}:*` : '1:*');
      const localCount = (this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE folder = ?').get(path) as { n: number }).n;
      this.db
        .prepare('UPDATE folders SET uidvalidity = ?, last_sync = ?, server_count = ?, local_count = ? WHERE path = ?')
        .run(uidvalidity, Date.now(), serverUids.length, localCount, path);
      if (missing.length <= take.length) setMeta(this.db, `done:${path}`, '1');
      return { added, remaining: missing.length - take.length };
    } finally {
      // Didn't get that far (the connection dropped): the next look answers them.
      this.asked.unshift(...asked);
      lock.release();
    }
  }

  private notify(ids: number[]): void {
    const recent = this.db
      .prepare(
        `SELECT m.id FROM messages m LEFT JOIN folders f ON f.path = m.folder LEFT JOIN st.msg_state s ON s.key = m.key
         WHERE m.id IN (${ids.join(',')}) AND m.seen = 0 AND m.date > ? AND ${SPAM_SQL} = 0 AND s.archived_at IS NULL`,
      )
      .all(Date.now() - 2 * 86_400_000) as { id: number }[];
    if (recent.length && this.settings().notify) this.opts.onNewMail?.(recent.map((r) => r.id), this.id);
  }

  /** Read/star marks changed elsewhere (another app, the provider's website). */
  private async refreshFlags(client: ImapFlow, path: string, uidvalidity: number, range = '1:*'): Promise<void> {
    // Marks still to be sent count as they are here; the rest of the message follows the provider.
    const bits: Record<string, number> = { '\\Seen': 1, '\\Flagged': 2, '\\Answered': 4 };
    const pending = new Map<number, number>();
    for (const r of this.db.prepare('SELECT uid, flag FROM pending WHERE folder = ? AND uidvalidity = ?').all(path, uidvalidity) as { uid: number; flag: string }[])
      pending.set(r.uid, (pending.get(r.uid) ?? 0) | (bits[r.flag] ?? 0));
    const current = new Map<number, number>();
    for (const r of this.db.prepare('SELECT uid, seen | (flagged << 1) | (answered << 2) AS f FROM messages WHERE folder = ? AND uidvalidity = ?').all(path, uidvalidity) as {
      uid: number;
      f: number;
    }[])
      current.set(r.uid, r.f);
    const changes: [number, number][] = [];
    for await (const msg of client.fetch(range, { uid: true, flags: true }, { uid: true })) {
      const fl = msg.flags ?? new Set<string>();
      const there = (fl.has('\\Seen') ? 1 : 0) | (fl.has('\\Flagged') ? 2 : 0) | (fl.has('\\Answered') ? 4 : 0);
      const had = current.get(msg.uid);
      const ours = pending.get(msg.uid) ?? 0;
      const f = (there & ~ours) | ((had ?? 0) & ours);
      if (had !== undefined && had !== f) changes.push([msg.uid, f]);
    }
    if (!changes.length) return;
    tx(this.db, () => {
      const up = this.db.prepare('UPDATE messages SET seen = ?, flagged = ?, answered = ? WHERE folder = ? AND uidvalidity = ? AND uid = ?');
      for (const [uid, f] of changes) up.run(f & 1, (f >> 1) & 1, (f >> 2) & 1, path, uidvalidity, uid);
    });
  }

  /**
   * Sends queued read/star marks, up to 100 messages per IMAP command. A mark leaves the queue once the provider has
   * taken it. One that failed is sent on its own from then on, after the others, so it can't hold them up.
   * A mark changed while it's on its way is a new row, maybe with the same id: a row is only touched if it still says
   * what was sent.
   */
  private async pushPending(client: ImapFlow): Promise<void> {
    type Row = { id: number; uid: number; flag: string; value: number; tries: number; created_at: number };
    const same = 'id = ? AND uid = ? AND flag = ? AND value = ?';
    const args = (r: Row) => [r.id, r.uid, r.flag, r.value];
    const forget = (rows: Row[]) => {
      for (const r of rows) {
        this.db.prepare(`DELETE FROM pending WHERE ${same}`).run(...args(r));
        this.hangUps.delete(args(r).join());
      }
    };
    const failed = (rows: Row[]) => tx(this.db, () => {
      for (const r of rows) this.db.prepare(`UPDATE pending SET tries = tries + 1 WHERE ${same}`).run(...args(r));
    });
    // Folders from an import exist only here.
    this.db.prepare("DELETE FROM pending WHERE folder LIKE 'import:%'").run();
    const folders = this.db
      .prepare('SELECT DISTINCT p.folder, f.imap_path FROM pending p JOIN folders f ON f.path = p.folder WHERE f.account = ?')
      .all(this.id) as { folder: string; imap_path: string }[];
    for (const { folder, imap_path } of folders) {
      let lock;
      try {
        lock = await client.getMailboxLock(imap_path);
      } catch (e) {
        if (!client.usable) throw e;
        this.log(`couldn't open ${folder} to set marks: ${(e as Error).message}; trying again later`);
        continue;
      }
      try {
        if (!client.mailbox) throw new Error('the connection dropped before the marks were sent');
        this.db.prepare('DELETE FROM pending WHERE folder = ? AND uidvalidity != ?').run(folder, Number(client.mailbox.uidValidity));
        const kinds = this.db.prepare('SELECT DISTINCT flag, value FROM pending WHERE folder = ?').all(folder) as { flag: string; value: number }[];
        for (const { flag, value } of kinds) {
          const what = `${value ? '' : 'no '}${flag} in ${folder}`;
          const rows = this.db.prepare('SELECT * FROM pending WHERE folder = ? AND flag = ? AND value = ? ORDER BY tries, id').all(folder, flag, value) as Row[];
          /** True when the provider took them. */
          const send = async (some: Row[]): Promise<boolean> => {
            // Only what's still wanted by now.
            const batch = some.filter((x) => this.db.prepare(`SELECT 1 FROM pending WHERE ${same}`).get(...args(x)));
            if (!batch.length) return true;
            const uids = batch.map((x) => x.uid).join(',');
            // imapflow answers false, without an error, when the provider refuses or the connection drops.
            const ok = value ? await client.messageFlagsAdd(uids, [flag], { uid: true }) : await client.messageFlagsRemove(uids, [flag], { uid: true });
            if (ok) forget(batch);
            else if (!client.usable) {
              if (!this.stopped) {
                failed(batch);
                const k = args(batch[0]).join();
                if (batch.length === 1) this.hangUps.set(k, (this.hangUps.get(k) ?? 0) + 1);
                if ((this.hangUps.get(k) ?? 0) >= MARK_TRIES) {
                  this.log(`gave up setting ${what}: the connection drops every time`);
                  forget(batch);
                }
              }
              throw new Error('the connection dropped while sending marks');
            }
            return ok;
          };
          const alone = rows.filter((x) => x.tries || rows.length === 1);
          const fresh = rows.filter((x) => !alone.includes(x));
          for (let i = 0; i < fresh.length; i += 100) {
            const batch = fresh.slice(i, i + 100);
            if (await send(batch)) continue;
            this.log(`couldn't set ${what}: the provider refused; trying one by one`);
            alone.unshift(...batch);
            break;
          }
          let refusals = 0; // in a row: then it's not about one message
          for (const x of alone) {
            if (refusals >= MAX_REFUSALS) break;
            if (await send([x])) refusals = 0;
            else {
              refusals++;
              failed([x]);
              // A provider can refuse everything for hours: only what it still refuses after a day is dropped.
              if (x.tries + 1 >= MARK_TRIES && x.created_at <= Date.now() - (this.opts.timing?.giveUpMs ?? MARK_GIVE_UP_MS)) {
                this.log(`gave up setting ${what}: the provider keeps refusing`);
                forget([x]);
              }
            }
          }
        }
      } finally {
        lock.release();
      }
    }
  }

  /**
   * Checks inbox mail for red flags that hasn't been checked yet: mail from before red flags
   * existed, or all of it again when the checks change (RED_FLAGS_VERSION). The filter then
   * relearns, since red-flagged mail teaches it what spam looks like.
   */
  private async maintainRedFlags(): Promise<void> {
    const vk = this.mk('red_flags_version');
    if (getMeta(this.db, vk) !== RED_FLAGS_VERSION) {
      this.db.prepare('UPDATE messages SET red_score = NULL WHERE account = ?').run(this.id);
      setMeta(this.db, vk, RED_FLAGS_VERSION);
    }
    const todo = this.db
      .prepare(`SELECT m.id FROM messages m JOIN folders f ON f.path = m.folder WHERE m.account = ? AND f.special = '\\Inbox' AND m.red_score IS NULL`)
      .all(this.id) as { id: number }[];
    if (!todo.length) return;
    this.log(`checking ${todo.length} inbox messages for red flags`);
    let caught = 0;
    const set = this.db.prepare('UPDATE messages SET red_score = ? WHERE id = ?');
    for (const { id } of todo) {
      const raw = readSource(this.db, id);
      let n = 0;
      try {
        if (raw) n = redFlagScore(redFlags(await parseMessage(raw)));
      } catch {
        /* unreadable: no flags */
      }
      set.run(n, id);
      if (n >= RED_FLAG_SPAM) caught++;
    }
    this.log(`red flags: ${caught} of ${todo.length} inbox messages look like spam`);
    if (todo.length > 100) setMeta(this.db, 'seed_at', '0');
  }

  /**
   * Once a week (and after the first download), relearns the spam filter's starting knowledge
   * from the provider's spam folder and read inbox mail, then scores recent inbox mail again.
   */
  private async maintainFilter(): Promise<void> {
    if (getMeta(this.db, this.mk('first_download_done')) !== '1') return;
    const last = Number(getMeta(this.db, 'seed_at') ?? 0);
    if (Date.now() - last < 7 * 86_400_000) return;
    this.log('teaching the spam filter from the spam folder and the inbox');
    const pick = (sql: string) => this.db.prepare(sql).all() as { id: number }[];
    const spam = pick(`SELECT m.id FROM messages m JOIN folders f ON f.path = m.folder LEFT JOIN st.msg_state s ON s.key = m.key
      WHERE (f.special = '\\Junk' AND COALESCE(s.spam, 1) = 1)
         OR (f.special = '\\Inbox' AND s.spam IS NULL AND m.rule_spam IS NULL AND m.red_score >= ${RED_FLAG_SPAM})
      ORDER BY m.date DESC LIMIT 1500`);
    const ham = pick(`SELECT m.id FROM messages m JOIN folders f ON f.path = m.folder LEFT JOIN st.msg_state s ON s.key = m.key
      WHERE f.special = '\\Inbox' AND m.seen = 1 AND COALESCE(s.spam, 0) = 0 AND m.rule_spam IS NOT 1
        AND (s.spam = 0 OR COALESCE(m.red_score, 0) < ${RED_FLAG_SPAM}) ORDER BY m.date DESC LIMIT 3000`);
    const samples: { toks: string[]; spam: boolean }[] = [];
    for (const [list, isSpam] of [[spam, true], [ham, false]] as const) {
      for (const { id } of list) {
        const raw = readSource(this.db, id);
        if (!raw) continue;
        try {
          samples.push({ toks: tokens(await parseMessage(raw)), spam: isSpam });
        } catch {
          /* skip unreadable */
        }
      }
    }
    rebuildSeed(this.db, samples);
    setMeta(this.db, 'seed_at', String(Date.now()));
    // Score the last 90 days of inbox mail with what it now knows.
    const recent = pick(`SELECT m.id FROM messages m JOIN folders f ON f.path = m.folder WHERE f.special = '\\Inbox' AND m.date > ${Date.now() - 90 * 86_400_000}`);
    let flagged = 0;
    for (const { id } of recent) {
      const raw = readSource(this.db, id);
      if (!raw) continue;
      const s = score(this.db, tokens(await parseMessage(raw)));
      this.db.prepare('UPDATE messages SET auto_spam = ? WHERE id = ?').run(s, id);
      if (s != null && s >= SPAM_THRESHOLD) flagged++;
    }
    this.log(`spam filter: learned from ${spam.length} spam and ${ham.length} inbox messages; ${flagged} recent inbox messages look like spam`);
  }
}
