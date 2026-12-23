// Two accounts against a real IMAP server (not part of `npm test`); start Dovecot as in imap.ts, then
//   node test/integration/accounts.ts
import { ImapFlow } from 'imapflow';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { openDb, setSetting } from '../../src/server/db.ts';
import { Accounts } from '../../src/server/accounts.ts';
import { list } from '../../src/server/mailbox.ts';

const stamp = Date.now();
const users = { main: `main${stamp}@example.com`, spam: `spam${stamp}@example.com` };
const dir = mkdtempSync(join(tmpdir(), 'inkwell-acc-'));
mkdirSync(join(dir, 'accounts'));
const env = (u: string) => `INKWELL_ADDRESS=${u}\nINKWELL_IMAP_HOST=127.0.0.1\nINKWELL_PASSWORD=pass\n`;
writeFileSync(join(dir, 'account.env'), env(users.main));

const connect = (u: string) => new ImapFlow({ host: '127.0.0.1', port: 31993, secure: true, tls: { rejectUnauthorized: false }, auth: { user: u, pass: 'pass' }, logger: false });
const msg = (i: number, who: string) => `From: P${i} <p${i}@example.org>\r\nTo: ${who}\r\nSubject: ${who.slice(0, 4)} message ${i}\r\nMessage-ID: <${who}-${i}@x>\r\n\r\nhello ${i}\r\n`;
const a = connect(users.main);
await a.connect();
for (let i = 0; i < 5; i++) await a.append('INBOX', msg(i, users.main));
const b = connect(users.spam);
await b.connect();
await b.mailboxCreate('Old stuff').catch(() => {});
// Two recent, three from 40 days ago (by the server's arrival date), one in a custom folder.
for (let i = 0; i < 2; i++) await b.append('INBOX', msg(i, users.spam));
for (let i = 2; i < 5; i++) await b.append('INBOX', msg(i, users.spam), [], new Date(Date.now() - 40 * 86_400_000));
await b.append('Old stuff', msg(9, users.spam));

const db = openDb(join(dir, 'data'));
const accounts = new Accounts(db, { mainFile: join(dir, 'account.env'), connect: { port: 31993, secure: true, tlsRejectUnauthorized: false }, log: () => {} });
accounts.start();
const until = async (what: string, fn: () => boolean, ms = 30000) => {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  console.log(`ok: ${what} (${Date.now() - t} ms)`);
};
const n = (view: string, account = 'all') => list(db, { view, account, limit: 200 }).items.length;

await until('main account downloads everything', () => n('inbox', 'main') === 5);
writeFileSync(join(dir, 'accounts', 'junk.env'), env(users.spam));
await until('a new account file is picked up; it keeps only the last 30 days, standard folders', () => n('inbox', 'junk') === 2);
assert.equal(n('all', 'junk'), 2, 'the custom folder is skipped');
assert.equal(n('inbox'), 7, 'all accounts together');
assert.ok(list(db, { view: 'inbox', account: 'junk' }).items.every((i) => i.account === 'junk'));

// Keep everything and every folder: older mail and the custom folder come in.
setSetting(db, 'account:junk', { keepDays: null, folders: 'all' });
accounts.wake('junk');
await until('changing the setting downloads the rest', () => n('inbox', 'junk') === 5 && n('all', 'junk') === 6);
// Back to 7 days: older ones leave this copy (the provider keeps them).
setSetting(db, 'account:junk', { keepDays: 7, folders: 'standard' });
accounts.wake('junk');
await until('the custom folder goes', () => n('all', 'junk') <= 5);
await new Promise((r) => setTimeout(r, 1000));
accounts.wake('junk'); // a second round confirms what the first didn't find
await until('shrinking the window removes older copies and the custom folder', () => n('inbox', 'junk') === 2 && n('all', 'junk') === 2);
assert.equal(((await b.status('INBOX', { messages: true })) || { messages: 0 }).messages, 5, 'the provider still has them');
assert.equal(n('inbox', 'main'), 5, 'the main account is untouched');

accounts.stop();
await a.logout();
await b.logout();
console.log('all good');
process.exit(0);
