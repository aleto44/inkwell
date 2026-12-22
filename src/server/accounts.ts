// Several mail accounts. The first is `main` (secrets/account.env, as before); each other one is a
// file in secrets/accounts/ (NAME.env, made by `inkwell-mail-login --account NAME`). Each runs its
// own Syncer. Files that appear or disappear are noticed within a few seconds.

import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DB } from './db.ts';
import { Syncer, accountSettings, readAccount, type Account, type AccountSettings, type SyncerOptions } from './sync.ts';

export const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{0,29}$/;

export interface AccountInfo extends AccountSettings {
  id: string;
  address: string | null;
  name: string;
  state: Syncer['status']['state'];
  error: string | null;
  lastRound: number | null;
  progress: Syncer['status']['progress'];
}

export class Accounts {
  private db: DB;
  private mainFile: string;
  private dir: string;
  private base: Omit<SyncerOptions, 'accountFile' | 'accountId' | 'statusFile'>;
  private statusDir: string | null;
  private syncers = new Map<string, Syncer>();
  private timer: NodeJS.Timeout | null = null;

  constructor(db: DB, opts: { mainFile: string; statusDir?: string } & Omit<SyncerOptions, 'accountFile' | 'accountId' | 'statusFile'>) {
    this.db = db;
    this.mainFile = opts.mainFile;
    this.dir = join(dirname(opts.mainFile), 'accounts');
    this.statusDir = opts.statusDir ?? null;
    const { mainFile: _m, statusDir: _s, ...base } = opts;
    this.base = base;
  }

  /** Account ids and their files: main always (it shows "no account" until set up), then the others. */
  files(): Map<string, string> {
    const out = new Map<string, string>([['main', this.mainFile]]);
    if (existsSync(this.dir)) {
      for (const f of readdirSync(this.dir).sort()) {
        const id = f.replace(/\.env$/, '');
        if (f.endsWith('.env') && ACCOUNT_ID.test(id) && id !== 'main') out.set(id, join(this.dir, f));
      }
    }
    return out;
  }

  /** Starts a Syncer for every account file, and keeps doing so as files come and go. */
  start(): void {
    const scan = () => {
      const files = this.files();
      for (const [id, file] of files) {
        if (this.syncers.has(id)) continue;
        const s = new Syncer(this.db, {
          ...this.base,
          accountId: id,
          accountFile: file,
          statusFile: this.statusDir ? join(this.statusDir, id === 'main' ? 'sync-status.json' : `sync-status-${id}.json`) : undefined,
        });
        this.syncers.set(id, s);
        s.run();
      }
      for (const [id, s] of this.syncers) {
        if (!files.has(id)) {
          s.stop();
          this.syncers.delete(id);
        }
      }
    };
    scan();
    this.timer = setInterval(scan, 5000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const s of this.syncers.values()) s.stop();
  }

  get(id: string): Syncer | undefined {
    return this.syncers.get(id);
  }

  account(id: string): Account | null {
    const file = this.files().get(id);
    return file ? readAccount(file) : null;
  }

  wake(id?: string): void {
    for (const [sid, s] of this.syncers) if (!id || id === sid) s.wake();
  }

  /** Looks for new mail in every account now; done when it's here (or after `ms`: false). */
  async checkNow(ms = 15_000): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), ms)));
    const all = Promise.all([...this.syncers.values()].map((s) => s.checkNow())).then(() => true);
    return Promise.race([all, late]).finally(() => clearTimeout(timer));
  }

  /** Every account with its sync state and settings, main first. */
  list(): AccountInfo[] {
    return [...this.files().keys()].map((id) => {
      const s = this.syncers.get(id);
      const acct = this.account(id);
      return {
        id,
        address: acct?.address ?? null,
        name: acct?.name ?? '',
        state: s?.status.state ?? 'no-account',
        error: s?.status.error ?? null,
        lastRound: s?.status.lastRound ?? null,
        progress: s?.status.progress ?? null,
        ...accountSettings(this.db, id),
      };
    });
  }
}
