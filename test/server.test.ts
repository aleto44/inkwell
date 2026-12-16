import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, backupState } from '../src/server/db.ts';
import { parseQuery } from '../src/server/query.ts';
import { parseMessage, storeMessage, messageKey } from '../src/server/ingest.ts';
import { act, list, thread } from '../src/server/mailbox.ts';
import { applySpamRules, rebuildSeed, score, tokens, train } from '../src/server/spam.ts';
import { sanitize, renderHtml } from '../src/server/render.ts';
import { createApp } from '../src/server/app.ts';
import { addClient } from '../src/server/clients.ts';
import { seedDemo } from '../src/server/demo.ts';
import { RED_FLAG_SPAM, redFlagScore, redFlags } from '../src/server/redflags.ts';
import { parseAuthResults, readHeaders, sendingServer } from '../src/server/sender.ts';
import { DatabaseSync } from 'node:sqlite';

const fresh = () => openDb(mkdtempSync(join(tmpdir(), 'inkwell-test-')));

const raw = (o: { id: string; from?: string; subject: string; body: string; refs?: string; date?: string }) =>
  new TextEncoder().encode(
    `From: ${o.from ?? 'Ann <ann@example.org>'}\r\nTo: me@example.com\r\nSubject: ${o.subject}\r\nMessage-ID: <${o.id}>\r\n` +
      (o.refs ? `References: <${o.refs}>\r\nIn-Reply-To: <${o.refs}>\r\n` : '') +
      `Date: ${o.date ?? 'Tue, 3 Mar 2020 10:00:00 +0000'}\r\nContent-Type: text/plain\r\n\r\n${o.body}\r\n`,
  );

let uid = 0;
async function add(db: ReturnType<typeof fresh>, folder: string, o: Parameters<typeof raw>[0], seen = false) {
  const r = raw(o);
  const p = await parseMessage(r);
  return storeMessage(db, r, p, { folder, uidvalidity: 1, uid: ++uid, seen, flagged: false, answered: false, size: r.length }, { self: 'me@example.com' })!;
}

function folders(db: ReturnType<typeof fresh>) {
  for (const [p, s] of [['INBOX', '\\Inbox'], ['Sent', '\\Sent'], ['Bulk', '\\Junk'], ['Trash', '\\Trash']])
    db.prepare('INSERT INTO folders (path, name, special) VALUES (?, ?, ?)').run(p, p, s);
}

test('query: operators and words', () => {
  const q = parseQuery('from:amazon receipt is:unread year:2019 has:attachment');
  assert.match(q.match, /sender : "amazon"/);
  assert.match(q.match, /"receipt"( |$)/, 'only the last word is a prefix');
  assert.match(parseQuery('rece').match, /"rece"\*/);
  assert.ok(q.where.includes('m.seen = 0'));
  assert.ok(q.where.includes('m.attachments > 0'));
  assert.deepEqual(q.params, [Date.UTC(2019, 0, 1), Date.UTC(2020, 0, 1)]);
  assert.equal(parseQuery('in:spam x').view, 'spam');
  assert.equal(parseQuery('in:"My Folder"').view, 'folder:My Folder');
  assert.equal(parseQuery('"exact phrase" ').match, '"exact phrase"');
  // A stray quote or odd characters never make a broken MATCH.
  assert.equal(parseQuery('"""').match, '');
});

test('message key: Message-ID, else a hash', () => {
  assert.equal(messageKey({ messageId: 'abc@x', date: 1, from: { name: '', addr: 'a@b' }, subject: 's' }), 'm:abc@x');
  assert.match(messageKey({ messageId: null, date: 1, from: { name: '', addr: 'a@b' }, subject: 's' }), /^h:[0-9a-f]{24}$/);
});

test('views, search, threads, local delete', async () => {
  const db = fresh();
  folders(db);
  const a = await add(db, 'INBOX', { id: 'a@x', subject: 'Quarterly receipts', body: 'Your receipt for the kayak rental' });
  const b = await add(db, 'Sent', { id: 'b@x', from: 'Me <me@example.com>', subject: 'Re: Quarterly receipts', body: 'thanks', refs: 'a@x' });
  await add(db, 'Bulk', { id: 'c@x', from: 'Spam <s@spam.example>', subject: 'WIN', body: 'prize' });
  assert.equal(list(db, { view: 'inbox' }).items.length, 1);
  assert.equal(list(db, { view: 'spam' }).items.length, 1);
  assert.equal(list(db, { view: 'all' }).items.length, 2);
  const s = list(db, { view: 'all', q: 'kayak' });
  assert.equal(s.items.length, 1);
  assert.match(s.items[0].hit!.body, /\u0002kayak\u0003/);
  assert.equal(list(db, { view: 'all', q: 'receipt' }).items.length, 2, 'stemming: receipts ~ receipt');
  assert.equal(thread(db, a).map((t) => t.id).join(), [a, b].join());
  await act(db, [a], 'delete');
  assert.equal(list(db, { view: 'inbox' }).items.length, 0);
  assert.equal(list(db, { view: 'deleted' }).items.length, 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM pending').get() as { n: number }).n, 0, 'deleting sends nothing to the provider');
  await act(db, [a], 'restore');
  await act(db, [a], 'read');
  assert.equal((db.prepare('SELECT flag, value FROM pending').get() as { flag: string }).flag, '\\Seen', 'read marks do go to the provider');
});

test('state survives downloading everything again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inkwell-test-'));
  let db = openDb(dir);
  folders(db);
  const a = await add(db, 'INBOX', { id: 'keep@x', subject: 'Hello', body: 'hi' });
  await act(db, [a], 'archive');
  // Lose the mail copy, keep state.db (what backups hold).
  const backup = join(dir, 'state-copy.db');
  backupState(db, backup);
  db.close();
  const dir2 = mkdtempSync(join(tmpdir(), 'inkwell-test-'));
  const { copyFileSync } = await import('node:fs');
  copyFileSync(backup, join(dir2, 'state.db'));
  db = openDb(dir2);
  folders(db);
  await add(db, 'INBOX', { id: 'keep@x', subject: 'Hello', body: 'hi' });
  assert.equal(list(db, { view: 'inbox' }).items.length, 0);
  assert.equal(list(db, { view: 'archive' }).items.length, 1);
});

test('spam rules and the learning filter', async () => {
  const db = fresh();
  folders(db);
  const x = await add(db, 'INBOX', { id: 'r1@x', from: 'Deals <deals@promo.example>', subject: 'Sale', body: 'buy now' });
  db.prepare("INSERT INTO st.rules (action, field, value, created_at) VALUES ('spam', 'domain', 'promo.example', 0)").run();
  applySpamRules(db);
  assert.equal(list(db, { view: 'spam' }).items[0].id, x);
  const spam = Array.from({ length: 50 }, (_, i) => ({ toks: tokens({ subject: `cheap pills ${i}`, text: 'viagra casino winner claim prize', from: { name: '', addr: `x${i}@bad.example` }, html: null }), spam: true }));
  const ham = Array.from({ length: 50 }, (_, i) => ({ toks: tokens({ subject: `meeting notes ${i}`, text: 'lunch tomorrow with the team about the project', from: { name: '', addr: `y${i}@work.example` }, html: null }), spam: false }));
  rebuildSeed(db, [...spam, ...ham]);
  const bad = score(db, tokens({ subject: 'claim your prize', text: 'casino winner viagra', from: { name: '', addr: 'z@bad.example' }, html: null }))!;
  const good = score(db, tokens({ subject: 'project lunch', text: 'notes about the team meeting tomorrow', from: { name: '', addr: 'q@work.example' }, html: null }))!;
  assert.ok(bad > 0.9, `spam scored ${bad}`);
  assert.ok(good < 0.1, `ham scored ${good}`);
  train(db, 'm:t@x', ['word'], true);
  train(db, 'm:t@x', ['word'], false);
  assert.deepEqual({ ...(db.prepare("SELECT spam, ham FROM st.bayes_user WHERE token = 'word'").get() as object) }, { spam: 0, ham: 1 }, 'relearning undoes the old lesson');
});

test('HTML is made safe', async () => {
  const s = sanitize('<p onclick="x()">hi</p><script>alert(1)</script><a href="javascript:alert(1)">x</a><meta http-equiv="refresh" content="0;url=http://e">');
  assert.doesNotMatch(s, /script|onclick|javascript:|refresh/i);
  const p = await parseMessage(new TextEncoder().encode('Subject: x\r\nContent-Type: text/html\r\n\r\n<img src="https://t.example/p.gif">'));
  assert.match(renderHtml(p, { images: false }), /img-src data: cid:;/);
  assert.match(renderHtml(p, { images: true }), /img-src data: cid: https: http:/);
});

test('API: pairing, listing, actions', async () => {
  const db = fresh();
  await seedDemo(db);
  const app = createApp(db);
  assert.equal((await app.request('/api/messages')).status, 401);
  const token = addClient(db, 'test');
  const h = { Authorization: `Bearer ${token}` };
  const inbox = (await (await app.request('/api/messages?view=inbox&limit=200', { headers: h })).json()) as { items: { id: number }[] };
  assert.ok(inbox.items.length > 5);
  const one = (await (await app.request(`/api/messages/${inbox.items[0].id}`, { headers: h })).json()) as { subject: string; conversation: unknown[] };
  assert.ok(one.subject);
  const res = await app.request('/api/actions', { method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [inbox.items[0].id], action: 'archive' }) });
  assert.equal(res.status, 200);
  const after = (await (await app.request('/api/messages?view=inbox&limit=200', { headers: h })).json()) as { items: unknown[] };
  assert.equal(after.items.length, inbox.items.length - 1);
  const search = (await (await app.request('/api/messages?view=all&q=' + encodeURIComponent('"unbalanced'), { headers: h })).json()) as { items: unknown[] };
  assert.ok(Array.isArray(search.items));
});

test('demo data has no real-looking addresses', async () => {
  const db = fresh();
  await seedDemo(db);
  const addrs = (db.prepare('SELECT DISTINCT from_addr FROM messages').all() as { from_addr: string }[]).map((r) => r.from_addr);
  for (const a of addrs) assert.match(a, /\.(example|example\.com|example\.net|example\.org)$|@example\.(com|net|org)$/, a);
  void DatabaseSync;
});

test("Yahoo's 10,000-message window: mail that slides out of view is kept", async () => {
  const { goneUids } = await import('../src/server/sync.ts');
  const server = Array.from({ length: 5 }, (_, i) => 101 + i); // 101..105 shown
  // A full window: 100 slid out (kept); 103 vanished inside the window (really gone).
  assert.deepEqual(goneUids([100, 101, 102, 103], server.filter((u) => u !== 103), 4), [103]);
  // Not full: anything missing is gone.
  assert.deepEqual(goneUids([100, 101], [101], 10), [100]);
});

test('import: mbox files, folders, duplicates', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { importPath, folderFor } = await import('../src/server/importer.ts');
  const db = fresh();
  folders(db);
  await add(db, 'INBOX', { id: 'dup@x', subject: 'Already synced', body: 'over IMAP' });
  const dir = mkdtempSync(join(tmpdir(), 'inkwell-mbox-'));
  mkdirSync(join(dir, 'export'));
  const msg = (id: string, subject: string, body: string, status = '') =>
    `From sender@example.org Tue Mar  3 10:00:00 2015\nFrom: Old <old@example.org>\nTo: me@example.com\nSubject: ${subject}\nMessage-ID: <${id}>\nDate: Tue, 3 Mar 2015 10:00:00 +0000\n${status}\n${body}\n\n`;
  writeFileSync(join(dir, 'export', 'Inbox.mbox'), msg('old1@x', 'From 2015', 'a line\n>From the start of a line', 'Status: RO\n') + msg('dup@x', 'Already synced', 'over IMAP') + msg('old2@x', 'Unread one', 'hello'));
  writeFileSync(join(dir, 'export', 'Old Projects.mbox'), msg('old3@x', 'Project notes', 'kayak plans'));
  const r = await importPath(db, join(dir, 'export'), { self: 'me@example.com', log: () => {} });
  assert.deepEqual(r, { read: 4, added: 3, skipped: 1, failed: 0 });
  assert.equal(folderFor('Sent Items.mbox').special, '\\Sent');
  const inbox = list(db, { view: 'inbox', limit: 50 }).items;
  assert.equal(inbox.length, 3, 'imported inbox mail shows in the inbox');
  const old1 = inbox.find((i) => i.subject === 'From 2015')!;
  assert.equal(old1.seen, true, 'Status: R means read');
  assert.equal(inbox.find((i) => i.subject === 'Unread one')!.seen, false);
  const full = await (await import('../src/server/mailbox.ts')).full(db, old1.id);
  assert.match(full!.text, /^From the start of a line/m, '>From is unescaped');
  assert.equal(list(db, { view: 'folder:import:Old Projects' }).items.length, 1);
  assert.equal(list(db, { view: 'all', q: 'kayak' }).items.length, 1);
  // Importing again adds nothing.
  assert.equal((await importPath(db, join(dir, 'export'), { self: 'me@example.com', log: () => {} })).added, 0);
});

test('spam filters page: each hidden message has one reason, and rescued mail is listed', async () => {
  const db = fresh();
  folders(db);
  const viaRule = await add(db, 'INBOX', { id: 's1@x', from: 'Deals <d@promo.example>', subject: 'Sale', body: 'x' });
  await add(db, 'Bulk', { id: 's2@x', from: 'Spam <s@spam.example>', subject: 'WIN', body: 'x' });
  await add(db, 'Bulk', { id: 's3@x', from: 'Friend <f@friend.example>', subject: 'Hi', body: 'x' });
  const mine = await add(db, 'INBOX', { id: 's4@x', subject: 'Annoying', body: 'x' });
  db.prepare("INSERT INTO st.rules (action, field, value, created_at) VALUES ('spam', 'domain', 'promo.example', 0)").run();
  db.prepare("INSERT INTO st.rules (action, field, value, created_at) VALUES ('notspam', 'from', 'f@friend.example', 1)").run();
  applySpamRules(db);
  await act(db, [mine], 'spam');
  const ids = (view: string) => list(db, { view }).items.map((i) => i.subject).sort();
  assert.deepEqual(ids('spam:rules'), ['Sale']);
  assert.deepEqual(ids('spam:provider'), ['WIN']);
  assert.deepEqual(ids('spam:you'), ['Annoying']);
  assert.deepEqual(ids('spam:rescued'), ['Hi']);
  assert.deepEqual(ids('spam').length, 3);
  const app = createApp(db);
  const h = { Authorization: `Bearer ${addClient(db, 't')}` };
  const sum = (await (await app.request('/api/spam/summary', { headers: h })).json()) as { reasons: Record<string, number>; rules: { action: string; count: number; id: number }[] };
  assert.deepEqual(sum.reasons, { 'spam:you': 1, 'spam:rules': 1, 'spam:provider': 1, 'spam:redflags': 0, 'spam:filter': 0, 'spam:rescued': 1 });
  assert.deepEqual(sum.rules.map((r) => [r.action, r.count]).sort(), [['notspam', 1], ['spam', 1]]);
  const byRule = (await (await app.request(`/api/messages?view=spam:rule:${sum.rules.find((r) => r.action === 'spam')!.id}`, { headers: h })).json()) as { items: { id: number }[] };
  assert.deepEqual(byRule.items.map((i) => i.id), [viaRule]);
  assert.equal((await app.request('/api/views/inbox/read', { method: 'POST', headers: h })).status, 404, 'mark-all is gone');
});

test('red flags: scam shapes count, ordinary mail does not', () => {
  const ids = (name: string, addr: string, subject: string, text = 'hello') => redFlags({ from: { name, addr }, subject, text }).map((f) => f.id).sort();
  const score = (name: string, addr: string, subject: string, text = 'hello') => redFlagScore(redFlags({ from: { name, addr }, subject, text }));
  // Real ones from a real inbox.
  assert.deepEqual(
    ids('CL0UD5torage5upportJ1IOXWKS4T8', 'x+5nlg@calema.racketivo.bond', "We've blocked your accountQCQYKCV2VI40QRQ", 'ALDI '.repeat(30) + 'Cloud Storage billing issue'),
    ['cheap-domain', 'name-leet', 'name-random', 'padding', 'subject-random'],
  );
  assert.ok(score('LASTREmiindeerrVSHJF4CQJN', 'k@wazosu.dynorix.my.id', "We've blocked your accountIQICD4WEFJC71ZI") >= RED_FLAG_SPAM);
  assert.ok(score('Coinbase', 'x@intowin.es', 'Deροsit Flagged fοr Verificatiοn') >= RED_FLAG_SPAM, 'Greek look-alikes');
  assert.ok(score('iCIoud', 'x@example.net', 'Your Ap\u200CpIe ID Needs Verification') >= RED_FLAG_SPAM, 'hidden character inside a word');
  // Ordinary mail, including shapes that look a bit like the above.
  for (const [name, addr, subject] of [
    ['Costco Travel', 'c@costcotravel.com', 'Costco Travel: Booking #C498126152'],
    ['JetBrains', 'b@jetbrains.com', 'JetBrains: Invoice INVJBA4542212'],
    ['MX5things LLC', 't@shipstation.com', 'Your order has been shipped!'],
    ['Ticketmaster', 'n@email.ticketmaster.com', 'Have Tickets You Need to Sell?\u200B'],
    ['Spruce', 's@crew.getspruce.com', '$30 Off with FREETIME30'],
    ['Zoë Müller', 'z@example.de', 'STRENGTH TRAINING'],
    ['Ru San', 'noreply@order.online', 'Your order (order #522be150)'],
  ])
    assert.ok(score(name, addr, subject) < RED_FLAG_SPAM, `${name}: ${subject}`);
  assert.deepEqual(ids('AMC', 'a@amctheatres.com', 'Your order', '&zwnj; '.repeat(40)), [], 'entities are not padding');
});

test('red flags: a hidden decoy newsletter under a picture, but not a newsletter\'s own hidden text', () => {
  const flagged = (addr: string, html: string) => redFlags({ from: { name: 'Deals', addr }, subject: 'Hi', text: '', html }).some((f) => f.id === 'hidden-decoy');
  const offers = Array.from({ length: 12 }, (_, i) => `<tr><td><a href="https://click.shoes.example/o/${i}">Up to ${i}% cashback on winter boots and coats</a></td></tr>`).join('');
  const footer = '<p>This email is sent by a third party. To stop receiving these, <a href="https://unsub.example">click here</a>.</p>';
  // What you see: one picture and a footer. What the filter reads: another company's newsletter.
  const decoy = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "x"><html><head><title>Email Template</title><style>.a{color:red}</style></head><body>
    <table style="display:none;width:100%"><tr><td><span style="display:none">&#847; &#847; &#847;</span><table>${offers}</table></td></tr></table>
    <a href="https://pics.example/x"><img src="https://pics.example/x.png" alt="Special Notification"></a>${footer}</body></html>`;
  assert.ok(flagged('news@autodeals.example', decoy));
  assert.ok(flagged('someone@gmail.com', decoy), 'from a free mail address');
  // A newsletter hiding a plain-text version of its pictures, linking to itself.
  assert.ok(!flagged('news@email.shoes.example', decoy), 'its own links');
  const plain = `<div style="display:none;max-height:0">${'For plain-text readers: our privacy notice explains what we collect and why. '.repeat(20)}</div><img src="https://shoes.example/hero.png">${footer}`;
  assert.ok(!flagged('news@shoes.example', plain), 'no links to anyone else');
  // Plenty of real text shown: a preview line and a hidden mobile layout are normal.
  const real = `<span style="display:none">Our winter sale starts today</span><div style="display:none">${offers}</div><div>${'Our winter sale starts today with new boots, coats and hats for everyone. '.repeat(8)}</div>`;
  assert.ok(!flagged('news@shoes.example', real));
  // A shorter decoy with its links stripped to "#", under a picture and nothing else.
  const dead = Array.from({ length: 6 }, (_, i) => `<tr><td><a href="#">Scarves and stoles, look ${i}</a></td></tr>`).join('');
  const stripped = `<table style="display:none"><tr><td><table>${dead}</table><p>${'Winter fragrances for every room. '.repeat(10)}</p></td></tr></table><a href="https://pics.example/x"><img src="https://pics.example/x.png" alt="image"></a>`;
  assert.ok(flagged('service@mortgage.example', stripped), 'nothing shown');
  const someText = stripped.replace('<a href="https://pics', `<p>${'Lower your monthly payment today. '.repeat(3)}</p><a href="https://pics`);
  assert.ok(flagged('service@mortgage.example', someText), 'dead hidden links');
  // A newsletter's own hidden preview line, with a "#" link or two, stays clean.
  const preview = `<div style="display:none">${'Our winter sale starts today. '.repeat(10)}<a href="#">View online</a></div><div>${'Our winter sale starts today with new boots, coats and hats for everyone. '.repeat(8)}</div>`;
  assert.ok(!flagged('news@shoes.example', preview), 'one dead link in a preview line');
});

test('red flags send inbox mail to Spam, with its own reason', async () => {
  const db = fresh();
  folders(db);
  const id = await add(db, 'INBOX', { id: 'r1@x', from: 'CL0UD5torage5upport <x@scam.bond>', subject: 'We blocked your accountQCQYKCV2VI40QRQ', body: 'x' });
  await add(db, 'INBOX', { id: 'r2@x', subject: 'Lunch', body: 'x' });
  db.prepare('UPDATE messages SET red_score = ? WHERE id = ?').run(RED_FLAG_SPAM + 1, id);
  assert.deepEqual(list(db, { view: 'spam:redflags' }).items.map((i) => i.id), [id]);
  assert.deepEqual(list(db, { view: 'inbox' }).items.map((i) => i.subject), ['Lunch']);
  await act(db, [id], 'notspam');
  assert.equal(list(db, { view: 'inbox' }).items.length, 2, 'you overrule red flags');
});

test('sender details: the provider\'s checks, the sending server, and a plain reading', async () => {
  const head =
    'Received: from 127.0.0.1 by atlas.yahoo.com with HTTP; Sun, 13 Dec 2026 15:29:06 +0000\r\n' +
    'Return-Path: <bounce@calema.racketivo.bond>\r\n' +
    'Authentication-Results: mta.yahoo.com;\r\n dkim=pass header.i=@calema-racketivo-bond.20260707.gappssmtp.com header.s=20260707;\r\n' +
    ' spf=pass smtp.mailfrom=calema.racketivo.bond;\r\n dmarc=pass(p=NONE) header.from=calema.racketivo.bond;\r\n' +
    'Received: from 209.85.161.43 (EHLO mail-oo1-f43.google.com)\r\n by 10.253.233.87 with SMTPs; Sun, 13 Dec 2026 15:29:06 +0000\r\n' +
    'Authentication-Results: fake.example; dmarc=pass header.from=paypal.com\r\n';
  const r = new TextEncoder().encode(head + 'From: x@y\r\nSubject: s\r\n\r\nbody');
  const hs = readHeaders(r);
  const auth = parseAuthResults(hs.find((h) => h.name === 'authentication-results')!.value);
  assert.deepEqual(auth, {
    by: 'mta.yahoo.com',
    spf: { result: 'pass', domain: 'calema.racketivo.bond' },
    dkim: [{ result: 'pass', domain: 'calema-racketivo-bond.20260707.gappssmtp.com' }],
    dmarc: { result: 'pass', domain: 'calema.racketivo.bond', policy: 'none' },
  });
  assert.deepEqual(sendingServer(hs.filter((h) => h.name === 'received').map((h) => h.value)), { host: 'mail-oo1-f43.google.com', ip: '209.85.161.43' });
  assert.deepEqual(parseAuthResults('mx.google.com; dmarc=fail (p=REJECT sp=REJECT dis=REJECT) header.from=paypal.com').dmarc, { result: 'fail', domain: 'paypal.com', policy: 'reject' });

  const db = fresh();
  folders(db);
  const fake = new TextEncoder().encode(
    'Authentication-Results: mta.yahoo.com; spf=softfail smtp.mailfrom=evil.example; dmarc=fail(p=REJECT) header.from=paypal.com\r\n' +
      'From: "service@paypal.com" <service@paypal.com>\r\nReply-To: help@evil.example\r\nTo: me@example.com\r\nSubject: Your account\r\nMessage-ID: <f@x>\r\n\r\nhi\r\n',
  );
  const p = await parseMessage(fake);
  const id = storeMessage(db, fake, p, { folder: 'INBOX', uidvalidity: 1, uid: 1, seen: false, flagged: false, answered: false, size: fake.length }, { self: 'me@example.com' })!;
  const app = createApp(db);
  const h = { Authorization: `Bearer ${addClient(db, 't')}` };
  const rep = (await (await app.request(`/api/messages/${id}/sender`, { headers: h })).json()) as { notes: { level: string; text: string }[]; replyTo: string };
  assert.equal(rep.replyTo, 'help@evil.example');
  assert.equal(rep.notes[0].level, 'bad');
  assert.match(rep.notes[0].text, /probably forged/);
  assert.ok(rep.notes.some((n) => n.level === 'warn' && n.text.includes('help@evil.example')));
  assert.ok(rep.notes.some((n) => n.text.startsWith('First message')));
});
