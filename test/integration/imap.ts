// End-to-end check of the sync against a real IMAP server (not part of `npm test`).
// Start one first:  docker run -d --rm --name inkwell-test-imap -p 127.0.0.1:31993:993 dovecot/dovecot:2.3-latest
// Then:             node test/integration/imap.ts   (any user, password "pass")

import { ImapFlow } from 'imapflow';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { openDb } from '../../src/server/db.ts';
import { Syncer } from '../../src/server/sync.ts';
import { act, list } from '../../src/server/mailbox.ts';

const user = `test${Date.now()}`;
const dir = mkdtempSync(join(tmpdir(), 'inkwell-it-'));
const acctFile = join(dir, 'account.env');
writeFileSync(acctFile, `INKWELL_ADDRESS=${user}@example.com\nINKWELL_NAME=Test\nINKWELL_IMAP_HOST=127.0.0.1\nINKWELL_PASSWORD=pass\n`);

const admin = new ImapFlow({ host: '127.0.0.1', port: 31993, secure: true, tls: { rejectUnauthorized: false }, auth: { user: `${user}@example.com`, pass: 'pass' }, logger: false });
await admin.connect();
for (const f of ['Sent', 'Junk', 'Trash']) await admin.mailboxCreate(f).catch(() => {});
const msg = (i: number, extra = '') =>
  `From: Person ${i} <p${i}@example.org>\r\nTo: ${user}@example.com\r\nSubject: Hello number ${i}${extra}\r\nMessage-ID: <m${i}-${user}@example.org>\r\nDate: ${new Date(Date.now() - (100 - i) * 3600e3).toUTCString()}\r\n\r\nBody of message ${i} about quokkas.\r\n`;
for (let i = 0; i < 60; i++) await admin.append('INBOX', msg(i), i % 3 ? ['\\Seen'] : []);
await admin.append('Sent', msg(100, ' (sent)'), ['\\Seen']);
await admin.append('Junk', `From: Spammer <win@spam.example>\r\nTo: ${user}@example.com\r\nSubject: WIN NOW\r\nMessage-ID: <spam1@spam.example>\r\n\r\nClaim prize\r\n`);

const db = openDb(join(dir, 'data'));
const arrived: number[] = [];
const syncer = new Syncer(db, { accountFile: acctFile, connect: { port: 31993, secure: true, tlsRejectUnauthorized: false }, onNewMail: (ids) => arrived.push(...ids), log: (m) => console.log('  sync:', m) });
syncer.run();

const until = async (what: string, fn: () => boolean, ms = 30000) => {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error(`timed out waiting for: ${what} (status ${JSON.stringify(syncer.status)})`);
    await new Promise((r) => setTimeout(r, 200));
  }
  console.log(`ok: ${what} (${Date.now() - t} ms)`);
};
const count = (view: string, q?: string) => list(db, { view, q, limit: 200 }).items.length;

await until('first download', () => count('inbox') === 60 && count('sent') === 1 && count('spam') === 1);
assert.equal(list(db, { view: 'inbox', q: 'is:unread', limit: 200 }).items.length, 20);
assert.equal(count('anywhere', 'quokka'), 61);

// Read mark goes to the server.
const first = list(db, { view: 'inbox', q: 'is:unread', limit: 1 }).items[0];
await act(db, [first.id], 'read');
syncer.wake();
await until('read mark reaches the server', () => (db.prepare('SELECT COUNT(*) AS n FROM pending').get() as { n: number }).n === 0);
await admin.mailboxOpen('INBOX');
const uid = (db.prepare('SELECT uid FROM messages WHERE id = ?').get(first.id) as { uid: number }).uid;
const fetched = await admin.fetchOne(String(uid), { flags: true }, { uid: true });
assert.ok(fetched && fetched.flags?.has('\\Seen'), 'the server has the read mark');

// New mail arrives through IDLE.
await new Promise((r) => setTimeout(r, 1500));
await admin.append('INBOX', msg(200, ' (new)'));
await until('new mail through IDLE', () => arrived.length === 1, 15000).catch((e) => { console.log('inbox rows', db.prepare("SELECT COUNT(*) AS n, MAX(uid) AS u FROM messages WHERE folder = 'INBOX'").get(), 'arrived', arrived); throw e; });

// Read elsewhere: the mark comes back on the next full round; force one by waking.
// Deleting here keeps it at the provider.
const del = list(db, { view: 'inbox', limit: 1 }).items[0];
await act(db, [del.id], 'delete');
assert.equal(count('inbox'), 60);
assert.equal(count('deleted'), 1);
const status = await admin.status('INBOX', { messages: true });
assert.equal(status && status.messages, 61, 'the provider still has it');
console.log('ok: delete is local only');

// Deleted at the provider: gone here too.
await admin.mailboxOpen('INBOX');
await admin.messageDelete('1:5');
syncer.wake();
await until('expunged at the provider -> removed here', () => (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE folder = 'INBOX'").get() as { n: number }).n === 56, 15000);

// Asked to check: the mail is here when it answers.
await admin.append('INBOX', msg(201, ' (asked)'));
await syncer.checkNow();
assert.equal(arrived.length, 2, 'checkNow answers after the new mail is in');
console.log('ok: checkNow');
syncer.stop();

// A provider that never announces new mail (no IDLE here), and that drops the connection.
const db2 = openDb(join(dir, 'data2'));
const arrived2: number[] = [];
const log2: string[] = [];
const quiet = new Syncer(db2, {
  accountFile: acctFile,
  connect: { port: 31993, secure: true, tlsRejectUnauthorized: false, disableAutoIdle: true },
  timing: { steadyMs: 0 },
  onNewMail: (ids) => arrived2.push(...ids),
  log: (m) => (log2.push(m), console.log('  quiet:', m)),
});
quiet.run();
const idle = () => quiet.status.state === 'idle';
await until('second first download', () => idle() && list(db2, { view: 'inbox', limit: 200 }).items.length === 57);
await new Promise((r) => setTimeout(r, 2500));
await admin.append('INBOX', msg(202, ' (unannounced)'));
await new Promise((r) => setTimeout(r, 2000));
assert.equal(arrived2.length, 0, 'no polling of our own');
await quiet.checkNow();
assert.equal(arrived2.length, 1, 'unannounced mail comes when asked for');
await until('waiting again', idle);
(quiet as unknown as { client: ImapFlow }).client.close();
await until('reconnected after a drop', () => log2.filter((m) => m.startsWith('connected')).length === 2 && idle(), 8000);
await admin.append('INBOX', msg(203, ' (after the drop)'));
await quiet.checkNow();
assert.equal(arrived2.length, 2, 'new mail after a drop');
quiet.stop();

await admin.logout();
console.log('all good');
process.exit(0);
