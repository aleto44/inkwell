// The sync, against a small made-up mail server that can refuse things a real one rarely does.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/server/db.ts';
import { Syncer } from '../src/server/sync.ts';

type Answer = 'refuse' | 'nothing' | undefined;

/** Just enough IMAP for the sync. `folders` maps a folder to its message numbers; `onSearch` can spoil the next answer. */
async function mailServer(t: TestContext, folders: Record<string, number[]>) {
  const server = { folders, onSearch: (_folder: string): Answer => undefined, port: 0 };
  const sockets = new Set<Socket>();
  const net = createServer((s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
    let open = '';
    let idle = '';
    let buffered = '';
    const say = (...lines: string[]) => s.write(lines.map((l) => l + '\r\n').join(''));
    const command = (line: string) => {
      if (idle && line === 'DONE') return say(`${idle} OK done`), void (idle = '');
      const [, tag, cmd, rest] = line.match(/^(\S+) ((?:UID )?\S+) ?(.*)$/)!;
      const uids = folders[open] ?? [];
      switch (cmd.toUpperCase()) {
        case 'CAPABILITY':
          return say('* CAPABILITY IMAP4rev1 IDLE SPECIAL-USE', `${tag} OK done`);
        case 'LIST':
          if (/ ""$/.test(line)) return say('* LIST (\\Noselect) "/" ""', `${tag} OK done`);
          return say(...Object.keys(folders).map((f) => `* LIST (\\HasNoChildren${f === 'Bulk' ? ' \\Junk' : ''}) "/" "${f}"`), `${tag} OK done`);
        case 'SELECT':
          open = rest.replace(/"/g, '').split(' (')[0];
          return say(
            '* FLAGS (\\Seen \\Flagged \\Answered)', `* ${folders[open].length} EXISTS`, '* OK [UIDVALIDITY 7] ok', `* OK [UIDNEXT ${Math.max(0, ...folders[open]) + 1}] ok`,
            `${tag} OK [READ-WRITE] done`,
          );
        case 'UID SEARCH': {
          const answer = server.onSearch(open);
          if (answer === 'refuse') return say(`${tag} NO [UNAVAILABLE] Try again later`);
          return say(`* SEARCH${answer === 'nothing' ? '' : uids.map((u) => ` ${u}`).join('')}`, `${tag} OK done`);
        }
        case 'UID FETCH': {
          const [set] = rest.split(' ');
          const wanted = set.includes('*') ? uids : uids.filter((u) => set.split(',').some((p) => { const [a, b = a] = p.split(':').map(Number); return u >= a && u <= b; }));
          for (const u of wanted) {
            const source = `From: Ann <ann@example.org>\r\nTo: me@example.com\r\nSubject: Hello ${u}\r\nMessage-ID: <${open}-${u}@example.org>\r\nDate: Tue, 3 Mar 2020 10:00:00 +0000\r\n\r\nhi\r\n`;
            const body = /BODY/.test(rest) ? ` RFC822.SIZE ${source.length} INTERNALDATE "03-Mar-2020 10:00:00 +0000" BODY[] {${source.length}}\r\n${source}` : '';
            say(`* ${uids.indexOf(u) + 1} FETCH (UID ${u} FLAGS ()${body})`);
          }
          return say(`${tag} OK done`);
        }
        case 'IDLE':
          idle = tag;
          return say('+ waiting');
        default:
          return say(`${tag} OK done`);
      }
    };
    say('* OK ready');
    s.on('data', (d) => {
      buffered += d.toString('latin1');
      for (let i; (i = buffered.indexOf('\r\n')) >= 0; ) {
        const line = buffered.slice(0, i);
        buffered = buffered.slice(i + 2);
        command(line);
      }
    });
  });
  await new Promise<void>((r) => net.listen(0, '127.0.0.1', r));
  t.after(() => (sockets.forEach((s) => s.destroy()), net.close()));
  server.port = (net.address() as AddressInfo).port;
  return server;
}

function startSync(t: TestContext, port: number) {
  const dir = mkdtempSync(join(tmpdir(), 'inkwell-sync-'));
  const accountFile = join(dir, 'account.env');
  writeFileSync(accountFile, 'INKWELL_ADDRESS=me@example.com\nINKWELL_IMAP_HOST=127.0.0.1\nINKWELL_PASSWORD=made-up\n');
  const db = openDb(join(dir));
  const log: string[] = [];
  const syncer = new Syncer(db, { accountFile, connect: { port, secure: false }, log: (m) => log.push(m) });
  const running = syncer.run();
  t.after(async () => (syncer.stop(), await running));
  const uids = (folder: string) => (db.prepare('SELECT uid FROM messages WHERE folder = ? ORDER BY uid').all(folder) as { uid: number }[]).map((r) => r.uid);
  const until = async (what: string, fn: () => boolean) => {
    for (const end = Date.now() + 60_000; !fn(); await new Promise((r) => setTimeout(r, 20)))
      if (Date.now() > end) assert.fail(`timed out waiting for: ${what} (${JSON.stringify(syncer.status)}, log: ${log.join(' | ')})`);
  };
  return { syncer, log, uids, until };
}

for (const answer of ['refuse', 'nothing'] as const) {
  const says = answer === 'refuse' ? 'refuses to list' : 'lists nothing of';
  test(`sync: a provider that ${says} the inbox doesn't empty the copy here`, async (t) => {
    const server = await mailServer(t, { INBOX: [1, 2, 3, 4, 5], Bulk: [1, 2] });
    const { syncer, uids, until } = startSync(t, server.port);
    await until('the first download', () => syncer.status.state === 'idle' && uids('INBOX').length === 5 && uids('Bulk').length === 2);
    let asked = 0;
    server.onSearch = (folder) => (folder === 'INBOX' && asked++ === 0 ? answer : undefined);
    const round = syncer.status.lastRound;
    syncer.wake();
    await until('the answer to that', () => asked > 0 && (syncer.status.state === 'error' || syncer.status.lastRound !== round));
    assert.deepEqual(uids('INBOX'), [1, 2, 3, 4, 5], 'everything is still here');
    assert.equal(syncer.status.state, 'error', "it's a failed round, tried again later");
    assert.match(syncer.status.error!, /INBOX/);
  });

  test(`sync: a provider that ${says} another folder doesn't hold up the rest`, async (t) => {
    const server = await mailServer(t, { INBOX: [1, 2, 3], Bulk: [1, 2], Later: [1] });
    const { syncer, log, uids, until } = startSync(t, server.port);
    await until('the first download', () => syncer.status.state === 'idle' && uids('INBOX').length === 3 && uids('Bulk').length === 2 && uids('Later').length === 1);
    server.onSearch = (folder) => (folder === 'Bulk' ? answer : undefined);
    server.folders.INBOX.push(4);
    server.folders.Later.push(2);
    syncer.wake();
    await until('new mail in the other folders', () => uids('INBOX').length === 4 && uids('Later').length === 2 && syncer.status.state === 'idle');
    assert.deepEqual(uids('Bulk'), [1, 2], 'its copy stays');
    assert.ok(log.some((l) => /^Bulk: .*skipping/.test(l)), log.join(' | '));
    // It answers again, with one message really gone.
    server.onSearch = () => undefined;
    server.folders.Bulk.shift();
    syncer.wake();
    await until('the deleted message to leave', () => uids('Bulk').join() === '2');
  });
}
