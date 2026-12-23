// The app's side, without a browser: what it needs from one is stood in for here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/server/db.ts';
import { parseMessage, storeMessage } from '../src/server/ingest.ts';
import { createApp } from '../src/server/app.ts';
import { addClient } from '../src/server/clients.ts';
import { openAttachment } from '../src/web/api.ts';
import { DraftSaver, NOTHING_TYPED, withTyped } from '../src/web/draft.ts';
import { holdReload, reloadWhenFree } from '../src/web/update.ts';

const stub = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

test('attachments: only pictures and PDFs open in a tab; an SVG, which can hold a script, is saved', async (t) => {
  const db = openDb(mkdtempSync(join(tmpdir(), 'inkwell-test-')));
  const files = [
    ['image/svg+xml', 'invite.svg'], ['IMAGE/SVG+XML', 'loud.svg'], ['image/svg', 'odd.svg'], ['text/html', 'page.html'], ['application/xhtml+xml', 'page.xhtml'],
    ['image/png', 'photo.png'], ['image/jpeg', 'photo.jpg'], ['application/pdf', 'ticket.pdf'],
  ];
  const raw = new TextEncoder().encode(
    'From: Eve <eve@example.org>\r\nTo: me@example.com\r\nSubject: Files\r\nMessage-ID: <files@example.org>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=B\r\n\r\n' +
      files.map(([type, name]) => `--B\r\nContent-Type: ${type}\r\nContent-Disposition: attachment; filename="${name}"\r\n\r\n<svg xmlns="http://www.w3.org/2000/svg"><script>steal()</script></svg>\r\n`).join('') +
      '--B--\r\n',
  );
  const parsed = await parseMessage(raw);
  const id = storeMessage(db, raw, parsed, { folder: 'INBOX', uidvalidity: 1, uid: 1, seen: false, flagged: false, answered: false, size: raw.length }, { self: 'me@example.com' })!;
  const app = createApp(db);
  const token = addClient(db, 'test');

  // The browser's part: a link is made and clicked, and either opens its blob in a tab or saves it.
  type Link = { href?: string; target?: string; download?: string; rel?: string; click(): void; remove(): void };
  const clicked: { link: Link; blob: Blob }[] = [];
  let blob: Blob;
  stub('localStorage', { getItem: () => token });
  stub('document', {
    createElement: (): Link => ({ click() { clicked.push({ link: this, blob }); }, remove() {} }),
    body: { appendChild() {} },
  });
  t.mock.method(globalThis, 'fetch', (path: string, init: RequestInit) => app.request(path, init));
  t.mock.method(URL, 'createObjectURL', (b: Blob) => ((blob = b), 'blob:made-up'));
  t.mock.method(globalThis, 'setTimeout', () => 0);

  for (const [i, f] of parsed.attachments.entries()) await openAttachment(id, i, f.filename, f.mimeType);
  const how = clicked.map(({ link, blob }) => [link.target === '_blank' && link.download === undefined ? 'opens' : 'saves', link.download ?? blob.type]);
  assert.deepEqual(how, [
    ['saves', 'invite.svg'], ['saves', 'loud.svg'], ['saves', 'odd.svg'], ['saves', 'page.html'], ['saves', 'page.xhtml'],
    ['opens', 'image/png'], ['opens', 'image/jpeg'], ['opens', 'application/pdf'],
  ]);

  // The server keeps to the same list when it's asked to show one.
  const asked = async (n: number) => {
    const r = await app.request(`/api/messages/${id}/attachments/${n}?inline=1`, { headers: { Authorization: `Bearer ${token}` } });
    return [r.headers.get('content-type'), r.headers.get('content-disposition')!.split(';')[0]];
  };
  assert.deepEqual(await asked(0), ['application/octet-stream', 'attachment']);
  assert.deepEqual(await asked(3), ['application/octet-stream', 'attachment']);
  assert.deepEqual(await asked(5), ['image/png', 'inline']);
});

const draft = (o: object = {}) => ({ id: 'draft-0001', to: [], cc: [], bcc: [], subject: '', text: '', ...o });
const alice = { name: 'Alice', addr: 'alice@example.org' };

test('writing: an address still being typed is on the message, and anything else typed there is pointed out', () => {
  const d = draft({ to: [alice] });
  const { draft: sent, left } = withTyped(d, { to: ' Bob@example.org', cc: 'carol@example.org;', bcc: '' });
  assert.deepEqual(sent.to.map((a) => a.addr), ['alice@example.org', 'bob@example.org']);
  assert.deepEqual(sent.cc.map((a) => a.addr), ['carol@example.org']);
  assert.deepEqual(left, NOTHING_TYPED);
  assert.deepEqual(d.to, [alice], 'the draft on screen is only replaced, not changed');
  assert.deepEqual(withTyped(d, { ...NOTHING_TYPED, to: 'ALICE@example.org' }).draft.to, [alice], 'nobody twice');
  assert.deepEqual(withTyped(d, { to: 'bob@example.org', cc: 'dan@example', bcc: ', ' }).left, { to: '', cc: 'dan@example', bcc: '' }, "half an address isn't dropped");
  assert.equal(withTyped(d, NOTHING_TYPED).draft, d);
});

test('writing: a draft counts as saved only once the server has it, newest version last', async (t) => {
  const db = openDb(mkdtempSync(join(tmpdir(), 'inkwell-test-')));
  const app = createApp(db);
  const token = addClient(db, 'test');
  stub('localStorage', { getItem: () => token });
  let trouble: 'offline' | 'full' | null = 'offline';
  let puts = 0;
  let slow = Promise.resolve();
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    puts++;
    await slow;
    if (trouble === 'offline') throw new TypeError('Failed to fetch');
    if (trouble === 'full') return new Response('{"error":"disk full"}', { status: 500 });
    return app.request(path, init);
  });
  const kept = () => (db.prepare('SELECT data FROM st.drafts').all() as { data: string }[]).map((r) => JSON.parse(r.data).text);

  const saver = new DraftSaver();
  let d = draft({ text: 'Dear Alice' });
  await assert.rejects(saver.save(() => d), /Failed to fetch/);
  trouble = 'full';
  await assert.rejects(saver.save(() => d), /disk full/);
  assert.deepEqual(kept(), []);
  trouble = null;
  await saver.save(() => d);
  assert.deepEqual(kept(), ['Dear Alice']);
  puts = 0;
  await saver.save(() => d);
  assert.equal(puts, 0, 'already there: closing works without a connection too');

  // Closing while the last save is still under way, and typing on meanwhile.
  let go = () => {};
  slow = new Promise((r) => (go = r));
  const older = draft({ text: 'Dear Alice, how' });
  const first = saver.save(() => older);
  d = draft({ text: 'Dear Alice, how are' });
  const second = saver.save(() => d);
  await new Promise((r) => setImmediate(r));
  d = draft({ text: 'Dear Alice, how are you' });
  go();
  await Promise.all([first, second]);
  assert.deepEqual(kept(), ['Dear Alice, how are you']);
});

test('a new version of the app never reloads the page under a message being written', () => {
  let reloads = 0;
  let onHide = () => {};
  const page = { hidden: false, addEventListener: (_: string, fn: () => void) => (onHide = fn) };
  stub('location', { reload: () => reloads++ });
  stub('document', page);
  reloadWhenFree();
  assert.equal(reloads, 1, 'nothing being written: at once');
  const closed = holdReload();
  reloadWhenFree();
  page.hidden = true;
  onHide();
  assert.equal(reloads, 1, 'writing: not even in the background');
  closed();
  page.hidden = false;
  onHide();
  assert.equal(reloads, 1, 'not while you look at it');
  page.hidden = true;
  onHide();
  assert.equal(reloads, 2);
});
