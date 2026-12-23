// Sending: who it goes to, and that it goes once.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { openDb } from '../src/server/db.ts';
import { parseMessage } from '../src/server/ingest.ts';
import { createApp } from '../src/server/app.ts';
import { addClient } from '../src/server/clients.ts';
import type { Accounts } from '../src/server/accounts.ts';
import type { Outgoing } from '../src/server/send.ts';

const account = { address: 'me@example.com', name: 'Me', password: 'made-up', smtpHost: 'smtp.example.com', imapHost: 'imap.example.com' };

function mailbox(deliver: (m: Outgoing) => Promise<void> = async () => {}) {
  const db = openDb(mkdtempSync(join(tmpdir(), 'inkwell-test-')));
  const sent: Outgoing[] = [];
  const accounts = { list: () => [], account: () => account, wake() {}, checkNow: async () => true } as unknown as Accounts;
  const app = createApp(db, { accounts, send: async (_, m) => { await deliver(m); sent.push(m); return { messageId: `<${sent.length}@example.com>` }; } });
  const headers = { Authorization: `Bearer ${addClient(db, 'test')}` };
  const send = async (fields: Record<string, string>, files: File[] = []) => {
    const form = new FormData();
    for (const [k, v] of Object.entries({ to: '[{"name":"","addr":"zoe@example.org"}]', text: 'hi', ...fields })) form.set(k, v);
    for (const f of files) form.append('file', f, f.name);
    const r = await app.request('/api/send', { method: 'POST', body: form, headers });
    return { status: r.status, ...((await r.json()) as { messageId?: string; error?: string }) };
  };
  return { db, app, headers, sent, send };
}

const people = (l: { name: string; addr: string }[]) => JSON.stringify(l);
/** As a page from before the recipients were sent as a list. */
const oldForm = (l: { name: string; addr: string }[]) => l.map((a) => (a.name ? `"${a.name.replace(/"/g, '')}" <${a.addr}>` : a.addr)).join(', ');

test('sending: a name, however crafted, never adds or changes a recipient', async () => {
  const { send, sent } = mailbox();
  for (const [header, name] of [
    ['"Doe, Jane"', 'Doe, Jane'],
    ['"Jane; Doe"', 'Jane; Doe'],
    ['"Jane \\"JD\\" Doe"', 'Jane "JD" Doe'],
    ['"a@example.org, eve@evil.example, b@example.org"', 'a@example.org, eve@evil.example, b@example.org'],
    ['"x\\" <eve@evil.example>, \\"y"', 'x" <eve@evil.example>, "y'],
    ['"<eve@evil.example>"', '<eve@evil.example>'],
    ['"Jane\\\\"', 'Jane\\'],
    ['=?utf-8?Q?Jane=0D=0ABcc:_eve=40evil.example=0A,eve=40evil.example?=', null],
  ] as const) {
    const { from } = await parseMessage(new TextEncoder().encode(`From: ${header} <jane@example.org>\r\nTo: me@example.com\r\nSubject: x\r\n\r\nhi\r\n`));
    assert.equal(from.addr, 'jane@example.org', header);
    if (name) assert.equal(from.name, name);
    for (const form of [people, oldForm]) {
      sent.length = 0;
      const r = await send({ to: form([from, { name: '', addr: 'zoe@example.org' }]), cc: form([]), draftId: `draft-${header}-${form.name}` });
      assert.equal(r.status, 200, `${header} (${form.name}): ${r.error}`);
      const out = await nodemailer.createTransport({ streamTransport: true, buffer: true }).sendMail({ from: 'me@example.com', to: sent[0].to, cc: sent[0].cc, text: 'x' });
      assert.deepEqual(out.envelope.to, ['jane@example.org', 'zoe@example.org'], `${header} (${form.name})`);
      const headers = String(out.message).split('\r\n\r\n')[0];
      assert.doesNotMatch(headers, /^Bcc:/im);
      const back = await parseMessage(new TextEncoder().encode(headers + '\r\n\r\n'));
      assert.deepEqual(back.to.map((a) => a.addr), ['jane@example.org', 'zoe@example.org'], headers);
      if (name && form === people) assert.equal(back.to[0].name, name);
    }
  }
  sent.length = 0;
  for (const addr of ['x,bob@example.org', 'bob@example', 'a@example.org>,<eve@evil.example', '']) assert.equal((await send({ to: people([{ name: '', addr }]) })).status, 400, addr);
  assert.equal((await send({ to: '[]' })).status, 400);
  assert.equal(sent.length, 0);
});

test('sending: the same message asked for again is not sent again', async () => {
  let go = () => {};
  let hold: Promise<void> = new Promise((r) => (go = r));
  let refuse = false;
  const { db, send, sent } = mailbox(async () => { await hold; if (refuse) throw new Error('mailbox busy'); });
  const mail = { draftId: 'draft-0001', subject: 'Lunch' };
  const file = (text: string) => new File([text], 'menu.txt', { type: 'text/plain' });

  // A double tap: the second comes while the first is on its way. Then once more, because the answer got lost.
  const both = [send(mail, [file('soup')]), send(mail, [file('soup')])];
  await new Promise((r) => setTimeout(r, 50));
  go();
  const [first, second] = await Promise.all(both);
  assert.equal(first.status, 200);
  assert.deepEqual(second, first);
  db.prepare("INSERT INTO st.drafts (id, data, updated_at) VALUES ('draft-0001', '{}', 1)").run();
  assert.deepEqual(await send(mail, [file('soup')]), first);
  assert.equal(sent.length, 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM st.drafts').get() as { n: number }).n, 0, 'and its draft goes');
  assert.equal((db.prepare("SELECT score FROM contacts WHERE addr = 'zoe@example.org'").get() as { score: number }).score, 5, 'counted once');

  // Anything different is another message, and so is the same one from another window.
  await send(mail, [file('cake')]);
  await send(mail);
  await send({ ...mail, subject: 'Dinner' });
  await send({ ...mail, to: people([{ name: '', addr: 'bob@example.org' }]) });
  await send({ ...mail, draftId: 'draft-0002' }, [file('soup')]);
  assert.equal(sent.length, 6);

  // One that didn't go out can be tried again.
  refuse = true;
  hold = Promise.resolve();
  assert.equal((await send({ draftId: 'draft-0003' })).error, 'Not sent: mailbox busy');
  refuse = false;
  assert.equal((await send({ draftId: 'draft-0003' })).status, 200);
  assert.equal(sent.length, 7);
});

test('sending: trouble after it went out is not "not sent", and a newer draft stays', async () => {
  const { db, app, headers, send, sent } = mailbox();
  const put = async (window: string, base: number, text: string) => {
    const r = await app.request(`/api/drafts/draft-0001?base=${base}`, { method: 'PUT', body: JSON.stringify({ window, text }), headers });
    return { status: r.status, ...((await r.json()) as { updatedAt: number }) };
  };
  const { updatedAt } = await put('phone', 0, 'one');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await put('desktop', updatedAt, 'one, and more')).status, 200);
  assert.equal((await send({ draftId: 'draft-0001', draftBase: String(updatedAt), window: 'phone' })).status, 200);
  assert.equal((db.prepare('SELECT data FROM st.drafts').all() as { data: string }[]).length, 1, "the desktop's version");
  db.exec('DROP TABLE contacts');
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.equal((await send({ draftId: 'draft-0002' })).status, 200);
  } finally {
    console.error = quiet;
  }
  assert.equal(sent.length, 2);
});

test('sending: what was written after tapping Send isn\'t deleted with the draft', async () => {
  let go!: () => void;
  const { db, send } = mailbox(() => new Promise<void>((r) => { go = r; }));
  const save = (text: string, at: number) =>
    db.prepare('INSERT OR REPLACE INTO st.drafts (id, data, updated_at) VALUES (?, ?, ?)').run('draft-0001', JSON.stringify({ text, window: 'w1' }), at);
  const left = () => (db.prepare('SELECT data FROM st.drafts').all() as { data: string }[]).map((r) => JSON.parse(r.data).text);
  for (const later of [true, false]) {
    save('hi', Date.now() - 1000);
    const s = send({ draftId: 'draft-0001', window: 'w1', text: `hi ${later}` });
    await new Promise((r) => setTimeout(r, 30));
    if (later) save('hi, and one more thing', Date.now());
    go();
    assert.equal((await s).status, 200);
    assert.deepEqual(left(), later ? ['hi, and one more thing'] : []);
  }
});
