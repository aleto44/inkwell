// The sync, against a small made-up mail server that can refuse things a real one rarely does.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, setSetting } from '../src/server/db.ts';
import { act } from '../src/server/mailbox.ts';
import { Syncer } from '../src/server/sync.ts';

type Answer = 'refuse' | 'nothing' | undefined;
type Say = (...lines: string[]) => void;

/** Just enough IMAP for the sync. `folders` maps a folder to its message numbers; `onSearch` can spoil an answer, and `instead` replaces any (true: done). */
async function mailServer(t: TestContext, folders: Record<string, number[]>) {
  const server = { folders, onSearch: (_folder: string): Answer => undefined, instead: (_command: string, _folder: string, _tag: string, _say: Say): boolean => false, validity: 7, port: 0,
    /** Marks per message, `folder/uid`. */ marks: new Map<string, Set<string>>(), /** Hangs up on everyone. */ drop: () => {},
    /** Refuses marks on these messages. */ refuse: (_uids: number[]) => false, saw: (_line: string) => {}, /** The messages the last command named. */ asked: [] as number[] };
  const sockets = new Set<Socket>();
  server.drop = () => sockets.forEach((s) => s.destroy());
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
      if (cmd.toUpperCase() === 'SELECT') open = rest.replace(/"/g, '').split(' (')[0];
      const uids = folders[open] ?? [];
      if (/^UID STORE/i.test(cmd)) server.asked = rest.split(' ')[0].split(',').flatMap((p) => { const [a, b = a] = p.split(':').map(Number); return Array.from({ length: b - a + 1 }, (_, i) => a + i); });
      if (!/ ""$/.test(line) && server.instead(cmd.toUpperCase(), open, tag, say)) return;
      switch (cmd.toUpperCase()) {
        case 'CAPABILITY':
          return say('* CAPABILITY IMAP4rev1 IDLE SPECIAL-USE', `${tag} OK done`);
        case 'LIST':
          if (/ ""$/.test(line)) return say('* LIST (\\Noselect) "/" ""', `${tag} OK done`);
          return say(...Object.keys(folders).map((f) => `* LIST (\\HasNoChildren${f === 'Bulk' ? ' \\Junk' : ''}) "/" "${f}"`), `${tag} OK done`);
        case 'SELECT':
          if (!folders[open]) return say(`${tag} NO no such folder`);
          return say(
            '* FLAGS (\\Seen \\Flagged \\Answered)', `* ${folders[open].length} EXISTS`, `* OK [UIDVALIDITY ${server.validity}] ok`, `* OK [UIDNEXT ${Math.max(0, ...folders[open]) + 1}] ok`,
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
            say(`* ${uids.indexOf(u) + 1} FETCH (UID ${u} FLAGS (${[...(server.marks.get(`${open}/${u}`) ?? [])].join(' ')})${body})`);
          }
          return say(`${tag} OK done`);
        }
        case 'UID STORE': {
          const [, sign, names] = rest.match(/^\S+ ([+-])FLAGS \((.*)\)$/)!;
          server.saw(line);
          if (server.refuse(server.asked)) return say(`${tag} NO refused`);
          for (const u of server.asked) {
            const marks = server.marks.get(`${open}/${u}`) ?? new Set<string>();
            for (const f of names.split(' ')) sign === '+' ? marks.add(f) : marks.delete(f);
            server.marks.set(`${open}/${u}`, marks);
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

function startSync(t: TestContext, port: number, o: { dir?: string; keepDays?: number; missingMs?: number; doubtMs?: number; steadyMs?: number; giveUpMs?: number } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'inkwell-sync-'));
  const accountFile = join(dir, 'account.env');
  writeFileSync(accountFile, 'INKWELL_ADDRESS=me@example.com\nINKWELL_IMAP_HOST=127.0.0.1\nINKWELL_PASSWORD=made-up\n');
  const db = openDb(join(dir));
  if (o.keepDays) setSetting(db, 'account:main', { keepDays: o.keepDays });
  const log: string[] = [];
  const syncer = new Syncer(db, { accountFile, connect: { port, secure: false }, timing: { missingMs: o.missingMs ?? 0, doubtMs: o.doubtMs ?? 0, steadyMs: o.steadyMs, giveUpMs: o.giveUpMs }, log: (m) => log.push(m) });
  const running = syncer.run();
  const stop = async () => (syncer.stop(), await running);
  t.after(stop);
  const uids = (folder: string) => (db.prepare('SELECT uid FROM messages WHERE folder = ? ORDER BY uid').all(folder) as { uid: number }[]).map((r) => r.uid);
  const until = async (what: string, fn: () => boolean) => {
    for (const end = Date.now() + 60_000; !fn(); await new Promise((r) => setTimeout(r, 20)))
      if (Date.now() > end) assert.fail(`timed out waiting for: ${what} (${JSON.stringify(syncer.status)}, log: ${log.join(' | ')})`);
  };
  /** One more round, from start to end. */
  const round = async () => {
    const before = syncer.status.lastRound;
    await new Promise((r) => setTimeout(r, 5));
    syncer.wake();
    await until('another round', () => syncer.status.state === 'idle' && syncer.status.lastRound !== before);
  };
  return { dir, db, syncer, log, uids, until, round, stop };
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

/** The usual mailbox, downloaded, with the sync waiting for the next round. */
async function mailbox(t: TestContext, o: Parameters<typeof startSync>[2] = {}) {
  const server = await mailServer(t, { INBOX: [1, 2, 3, 4, 5], Bulk: [1, 2], Later: [1, 2] });
  const sync = startSync(t, server.port, o);
  await sync.until('the first download', () => sync.syncer.status.state === 'idle' && sync.uids('INBOX').length === 5 && sync.uids('Bulk').length === 2 && sync.uids('Later').length === 2);
  /** Gives this answer to a command, for one round. */
  const once = (command: string, folder: string, answer: string[]) => {
    let rounds = 0;
    server.instead = (cmd, open, tag, say) => {
      if (cmd === 'LIST' && ++rounds === 2) server.instead = () => false;
      if (rounds > 1 || cmd !== command || (folder && open !== folder)) return false;
      say(...answer.map((l) => l.replace('TAG', tag)));
      return true;
    };
  };
  return { server, once, ...sync };
}

for (const [what, answer] of [['comes back empty', ['TAG OK done']], ['lacks the inbox', ['* LIST () "/" "Bulk"', 'TAG OK done']]] as const) {
  test(`sync: a list of folders that ${what} deletes nothing`, async (t) => {
    const { once, uids, syncer, until } = await mailbox(t);
    once('LIST', '', [...answer]);
    syncer.wake();
    await until('a failed round', () => syncer.status.state === 'error');
    assert.match(syncer.status.error!, /without the inbox/);
    assert.deepEqual([uids('INBOX').length, uids('Bulk').length, uids('Later').length], [5, 2, 2]);
  });
}

test('sync: a folder missing from the list goes only when it stays away, across restarts too', async (t) => {
  const first = await mailbox(t);
  first.once('LIST', '', ['* LIST () "/" "INBOX"', '* LIST () "/" "Bulk"', 'TAG OK done']);
  await first.round();
  assert.deepEqual(first.uids('Later'), [1, 2], 'missing once');
  await first.round(); // back again: that starts the count over
  delete first.server.folders.Later;
  await first.round();
  await first.round();
  assert.deepEqual(first.uids('Later'), [1, 2], 'missing twice');
  await first.stop();
  const again = startSync(t, first.server.port, { dir: first.dir });
  await again.until('the folder to go', () => again.uids('Later').length === 0);
  assert.ok(again.log.includes('Later: gone at the provider'), again.log.join(' | '));
  assert.deepEqual(again.uids('INBOX'), [1, 2, 3, 4, 5]);
});

test('sync: a missing folder stays for a while, however fast the rounds follow each other', async (t) => {
  const { server, round, uids } = await mailbox(t, { missingMs: 60_000 });
  delete server.folders.Later;
  for (let i = 0; i < 5; i++) await round();
  assert.deepEqual(uids('Later'), [1, 2]);
});

for (const [what, command, answer] of [
  ['lists only some of its messages', 'UID SEARCH', ['* SEARCH 4 5', 'TAG OK done']],
  ['says it is empty', 'SELECT', ['* 0 EXISTS', '* OK [UIDVALIDITY 7] ok', '* OK [UIDNEXT 6] ok', 'TAG OK [READ-WRITE] done']],
] as const) {
  test(`sync: an inbox that ${what}, once, keeps its copy here`, async (t) => {
    const { once, round, uids, log } = await mailbox(t);
    once(command, 'INBOX', [...answer]);
    for (let i = 0; i < 3; i++) {
      await round();
      assert.deepEqual(uids('INBOX'), [1, 2, 3, 4, 5]);
    }
    // Not even deleted and downloaded again in between.
    assert.ok(!log.some((l) => /removed at the provider/.test(l)), log.join(' | '));
  });
}

test('sync: messages really deleted elsewhere go at once, and an emptied folder with the second round', async (t) => {
  const { server, round, uids, until } = await mailbox(t);
  server.folders.INBOX.splice(0, 2);
  await round();
  assert.deepEqual(uids('INBOX'), [3, 4, 5]);
  server.folders.Bulk.length = 0;
  await round();
  assert.deepEqual(uids('Bulk'), [1, 2]);
  await round();
  await until('the emptied folder', () => uids('Bulk').length === 0);
  // A provider whose numbers never add up doesn't keep deleted mail here for good.
  server.instead = (cmd, open, tag, say) => cmd === 'UID SEARCH' && open === 'INBOX' && (say('* SEARCH 4 5', `${tag} OK done`), true);
  await round();
  assert.deepEqual(uids('INBOX'), [3, 4, 5]);
  await round();
  assert.deepEqual(uids('INBOX'), [4, 5]);
});

test('sync: an account that keeps the last days: one odd answer deletes nothing, a second one does', async (t) => {
  const { server, once, round, uids } = await mailbox(t, { keepDays: 3650 });
  once('UID SEARCH', 'INBOX', ['* SEARCH', 'TAG OK done']);
  await round();
  assert.deepEqual(uids('INBOX'), [1, 2, 3, 4, 5], 'nothing found, once');
  await round();
  once('UID SEARCH', 'INBOX', ['* SEARCH 5', 'TAG OK done']);
  await round();
  assert.deepEqual(uids('INBOX'), [1, 2, 3, 4, 5], 'only one found, once');
  server.folders.INBOX.splice(0, 2);
  server.folders.Bulk.length = 0;
  await round();
  await round();
  assert.deepEqual([uids('INBOX'), uids('Bulk')], [[3, 4, 5], []], 'really gone');
  once('UID SEARCH', 'INBOX', ['TAG OK done']);
  await round();
  assert.deepEqual(uids('INBOX'), [3, 4, 5], 'an answer without a list');
});

test('sync: an account that keeps the last days, with nothing recent, on a server that leaves the list out: the rest still syncs', async (t) => {
  const { server, round, uids } = await mailbox(t, { keepDays: 3650 });
  server.instead = (cmd, open, tag, say) => cmd === 'UID SEARCH' && open === 'INBOX' && (say(`${tag} OK done`), true);
  server.folders.Later.push(3);
  await round();
  assert.deepEqual(uids('Later'), [1, 2, 3]);
});

test('sync: the same odd answer twice within minutes is one bad moment, not two', async (t) => {
  const { server, round, uids } = await mailbox(t, { doubtMs: 60_000 });
  const real = server.folders.INBOX;
  server.folders.INBOX = [];
  await round(); await round(); await round();
  assert.deepEqual(uids('INBOX'), [1, 2, 3, 4, 5]);
  server.folders.INBOX = real;
  await round();
  assert.deepEqual(uids('INBOX'), [1, 2, 3, 4, 5]);
});

test('sync: a renumbered folder keeps its copy until the new numbers are known', async (t) => {
  const { server, once, round, uids, log } = await mailbox(t);
  server.validity = 8;
  server.folders.Bulk = [11, 12];
  once('UID SEARCH', 'Bulk', ['TAG NO [UNAVAILABLE] Try again later']);
  await round();
  assert.deepEqual(uids('Bulk'), [1, 2]);
  await round();
  assert.deepEqual(uids('Bulk'), [11, 12], log.join(' | '));
  server.validity = 9;
  server.folders.Later.length = 0;
  await round();
  assert.deepEqual(uids('Later'), [1, 2], 'renumbered and suddenly empty');
  await round();
  assert.deepEqual(uids('Later'), []);
});

// Read and star marks: made here, sent to the provider, and never lost on the way.
async function marking(t: TestContext, o: Parameters<typeof startSync>[2] = {}) {
  const box = await mailbox(t, o);
  const { db, server } = box;
  const mark = (action: 'read' | 'unread' | 'star', folder: string, uid: number) => act(db, [(db.prepare('SELECT id FROM messages WHERE folder = ? AND uid = ?').get(folder, uid) as { id: number }).id], action);
  const here = (folder: string, uid: number) => ({ ...(db.prepare('SELECT seen, flagged FROM messages WHERE folder = ? AND uid = ?').get(folder, uid) as { seen: number; flagged: number }) });
  const there = (folder: string, uid: number) => [...(server.marks.get(`${folder}/${uid}`) ?? [])].sort().join(' ');
  const waiting = () => (db.prepare('SELECT count(*) AS n FROM pending').get() as { n: number }).n;
  return { ...box, mark, here, there, waiting };
}

test('marks: read, star and unread reach the provider', async (t) => {
  const { mark, here, there, waiting, round } = await marking(t);
  await mark('read', 'INBOX', 1);
  await mark('star', 'INBOX', 1);
  await round();
  assert.equal(there('INBOX', 1), '\\Flagged \\Seen');
  await mark('unread', 'INBOX', 1);
  await round();
  assert.equal(there('INBOX', 1), '\\Flagged');
  assert.deepEqual(here('INBOX', 1), { seen: 0, flagged: 1 });
  assert.equal(waiting(), 0);
});

for (const [what, command] of [['refuses the mark', 'UID STORE'], ["won't open the folder", 'SELECT']] as const)
  test(`marks: a provider that ${what} gets it again next time`, async (t) => {
    const { server, mark, here, there, waiting, round } = await marking(t);
    await mark('read', 'Later', 2);
    let said = 0;
    server.instead = (cmd, open, tag, say) => cmd === command && open === 'Later' && !said++ && (say(`${tag} NO [UNAVAILABLE] Try again later`), true);
    await round();
    assert.equal(said > 0, true);
    assert.deepEqual([here('Later', 2).seen, there('Later', 2), waiting()], [1, '', 1], 'still read here, and still to be sent');
    await round();
    assert.deepEqual([here('Later', 2).seen, there('Later', 2), waiting()], [1, '\\Seen', 0]);
  });

for (const [what, command] of [['while a mark is sent', 'UID STORE'], ['while its folder is opened', 'SELECT']] as const)
  test(`marks: a connection that drops ${what} loses nothing`, async (t) => {
    const { server, syncer, mark, here, there, waiting, until } = await marking(t, { steadyMs: 0 });
    await mark('read', 'Later', 2);
    let dropped = 0;
    server.instead = (cmd, open) => cmd === command && open === 'Later' && !dropped++ && (server.drop(), true);
    syncer.wake();
    await until('the mark to arrive', () => dropped > 0 && there('Later', 2) === '\\Seen' && waiting() === 0);
    assert.equal(here('Later', 2).seen, 1);
  });

test("marks: one kind that's refused doesn't hold up the others, and isn't tried for ever", async (t) => {
  const { server, mark, there, waiting, round, log } = await marking(t, { giveUpMs: 0 });
  await mark('star', 'INBOX', 1);
  await mark('read', 'INBOX', 2);
  await mark('read', 'Later', 1);
  let asked = 0;
  server.instead = (cmd, open, tag, say) => cmd === 'UID STORE' && open === 'INBOX' && !there('INBOX', 2) && !asked++ && (say(`${tag} NO not here`), true);
  await round();
  assert.deepEqual([there('INBOX', 1), there('INBOX', 2), there('Later', 1), waiting()], ['', '\\Seen', '\\Seen', 1]);
  server.instead = (cmd, _open, tag, say) => cmd === 'UID STORE' && (say(`${tag} NO not here`), true);
  for (let i = 0; i < 8; i++) await round();
  assert.equal(waiting(), 1, 'nine tries');
  await round();
  assert.equal(waiting(), 0, 'ten');
  assert.ok(log.some((l) => /gave up/.test(l)), log.join(' | '));
});

test("marks: ten refusals within a day aren't enough to give up", async (t) => {
  const { server, mark, there, waiting, round } = await marking(t);
  await mark('star', 'INBOX', 1);
  server.instead = (cmd, _open, tag, say) => cmd === 'UID STORE' && (say(`${tag} NO not now`), true);
  for (let i = 0; i < 12; i++) await round();
  assert.equal(waiting(), 1);
  server.instead = () => false;
  await round();
  assert.deepEqual([there('INBOX', 1), waiting()], ['\\Flagged', 0]);
});

test('marks: one that makes the provider hang up every time blocks neither new mail nor the other marks, and is given up', async (t) => {
  const { server, syncer, mark, there, waiting, uids, until, log } = await marking(t, { steadyMs: 0 });
  for (const u of [1, 2, 3, 4, 5]) await mark('read', 'INBOX', u);
  await mark('read', 'Later', 1);
  let drops = 0;
  server.instead = (cmd, open) => cmd === 'UID STORE' && open === 'INBOX' && server.asked.includes(3) && (drops++, server.drop(), true);
  server.folders.INBOX.push(6);
  syncer.wake();
  await until('the new message', () => uids('INBOX').includes(6));
  await until('it to be given up', () => waiting() === 0);
  assert.deepEqual([1, 2, 3, 4, 5].map((u) => there('INBOX', u)), ['\\Seen', '\\Seen', '', '\\Seen', '\\Seen']);
  assert.equal(there('Later', 1), '\\Seen');
  assert.equal(drops, 11, 'once with the others, ten times alone');
  assert.ok(log.some((l) => /gave up/.test(l)), log.join(' | '));
});

test("marks: refused for a while and then one dropped connection isn't a reason to give up", async (t) => {
  const { server, syncer, mark, there, waiting, round, until } = await marking(t, { steadyMs: 0 });
  await mark('star', 'INBOX', 1);
  server.refuse = () => true;
  for (let i = 0; i < 12; i++) await round();
  let dropped = 0;
  server.instead = (cmd) => cmd === 'UID STORE' && !dropped++ && (server.drop(), true);
  server.refuse = () => false;
  syncer.wake();
  await until('the mark', () => there('INBOX', 1) === '\\Flagged' && waiting() === 0);
});

test('marks: refused messages next to each other hold up only themselves', async (t) => {
  const { server, db, round, waiting, there } = await marking(t);
  for (let u = 1; u <= 120; u++) db.prepare("INSERT INTO pending (folder, uidvalidity, uid, flag, value, created_at) VALUES ('INBOX', 7, ?, '\\Flagged', 1, ?)").run(u, Date.now());
  const bad = [1, 2, 3, 4, 5, 6, 7];
  server.refuse = (uids) => uids.some((u) => bad.includes(u));
  for (let i = 0; i < 4; i++) await round();
  assert.equal(waiting(), bad.length);
  assert.equal(there('INBOX', 120), '\\Flagged');
});

test("marks: one message the provider refuses doesn't hold up the others", async (t) => {
  const { server, mark, there, waiting, round } = await marking(t);
  for (const u of [1, 2, 3, 4, 5]) await mark('read', 'INBOX', u);
  let asked = 0;
  server.saw = (line) => void (/UID STORE/.test(line) && asked++);
  server.refuse = (uids) => uids.includes(3);
  await round();
  assert.deepEqual([1, 2, 3, 4, 5].map((u) => there('INBOX', u)), ['\\Seen', '\\Seen', '', '\\Seen', '\\Seen']);
  assert.equal(waiting(), 1);
  assert.equal(asked, 6);
  server.refuse = () => false;
  await round();
  assert.deepEqual([there('INBOX', 3), waiting()], ['\\Seen', 0]);
});

test('marks: a hundred refused at once is a few commands, not hundreds', async (t) => {
  const { server, db, round, waiting } = await marking(t);
  for (let u = 1; u <= 250; u++) db.prepare("INSERT INTO pending (folder, uidvalidity, uid, flag, value, created_at) VALUES ('INBOX', 7, ?, '\\Flagged', 1, ?)").run(u, Date.now());
  let asked = 0;
  server.saw = (line) => void (/UID STORE/.test(line) && asked++);
  server.refuse = () => true;
  await round();
  assert.equal(waiting(), 250);
  assert.equal(asked, 6);
  server.refuse = () => false;
  await round();
  assert.equal(waiting(), 0);
});

test('marks: changed while the first is on its way, the last one counts', async (t) => {
  const { server, mark, here, there, waiting, round, until } = await marking(t);
  await mark('read', 'INBOX', 1);
  let changed: Promise<unknown> | undefined;
  server.instead = (cmd, _open, tag, say) => {
    if (cmd !== 'UID STORE' || changed) return false;
    changed = mark('unread', 'INBOX', 1).then(() => (server.marks.set('INBOX/1', new Set(['\\Seen'])), say(`${tag} OK done`)));
    return true;
  };
  await round();
  await until('the change', () => !!changed);
  await round();
  assert.deepEqual([here('INBOX', 1).seen, there('INBOX', 1), waiting()], [0, '', 0]);
});

test('marks: while one waits, what another app did to that message still arrives', async (t) => {
  const { server, mark, here, round } = await marking(t);
  await mark('star', 'INBOX', 1);
  server.refuse = () => true;
  await round();
  server.marks.set('INBOX/1', new Set(['\\Seen']));
  await round();
  assert.deepEqual(here('INBOX', 1), { seen: 1, flagged: 1 });
});
