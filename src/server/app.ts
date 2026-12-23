// The HTTP API. Everything under /api needs a device token (Authorization: Bearer ...), except
// /api/ping (health check), /api/version and /api/pair.

import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import type { DB } from './db.ts';
import { getMeta } from './db.ts';
import { ACTIONS, SPAM_REASONS, VIEWS, act, counts, emptyView, full, list, parsed, row, thread, type Action } from './mailbox.ts';
import { checkToken, listClients, redeem, removeClient } from './clients.ts';
import { senderReport } from './sender.ts';
import { SPAM_THRESHOLD, applyFilingRulesWith, applySpamRules, listRules, ruleWhere, trainingSize, type Rule } from './spam.ts';
import { parseMessage, readSource, realAttachments } from './ingest.ts';
import { opensInTab } from '../shared/attachments.ts';
import { remoteImages, renderHtml, withInlineImages } from './render.ts';
import { isAddress, readRecipients, smtpSend, type Outgoing, type Sender } from './send.ts';
import { subscribe, unsubscribe, vapidKeys } from './push.ts';
import type { Accounts } from './accounts.ts';
import { ACCOUNT_ID } from './accounts.ts';
import { accountSettings } from './sync.ts';
import { getSetting, setSetting } from './db.ts';

export interface AppOptions {
  version?: Record<string, string>;
  accounts?: Accounts;
  send?: Sender;
}

type Env = { Variables: { client: { id: number; name: string } } };

const LABEL_COLORS = ['#8b7cff', '#3ec7ff', '#33d69f', '#ffb547', '#ff6b8b', '#c77dff', '#5ee0d0', '#ff8f5a'];
const MAX_UPLOAD = 25 * 1024 * 1024;

export function createApp(db: DB, opts: AppOptions = {}): Hono<Env> {
  const app = new Hono<Env>();
  const send = opts.send ?? smtpSend;

  app.get('/api/ping', (c) => c.text('ok'));
  app.get('/api/version', (c) => c.json(opts.version ?? {}));

  app.post('/api/pair', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { code?: unknown; name?: unknown };
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 60) : 'device';
    const token = typeof body.code === 'string' ? redeem(db, body.code, name) : null;
    if (!token) return c.json({ error: 'That code is wrong or has expired. Make a new one on the server.' }, 403);
    return c.json({ token });
  });

  app.use('/api/*', async (c, next) => {
    const auth = c.req.header('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : (c.req.query('token') ?? '');
    const client = token ? checkToken(db, token) : null;
    if (!client) return c.json({ error: 'not signed in' }, 401);
    c.set('client', client);
    c.header('Cache-Control', 'no-store');
    await next();
  });

  // ── Status ──
  app.get('/api/status', (c) => {
    const demo = getMeta(db, 'demo') === '1';
    const accounts = (
      demo
        ? [
            { id: 'main', address: 'jordan@example.com', name: 'Jordan Lee', state: 'idle' as const, error: null, lastRound: Date.now() - 40_000, progress: null, ...accountSettings(db, 'main') },
            { id: 'deals', address: 'jordan.deals@example.net', name: 'Jordan Lee', state: 'idle' as const, error: null, lastRound: Date.now() - 50_000, progress: null, ...accountSettings(db, 'deals') },
          ]
        : (opts.accounts?.list() ?? [])
    ).map((a) => ({ ...a, unread: counts(db, a.id).inbox }));
    const main = accounts[0];
    const s = main
      ? { state: main.state, address: main.address, error: main.error, lastRound: main.lastRound, progress: main.progress }
      : { state: 'no-account', address: null, error: null, lastRound: null, progress: null };
    const folders = db
      .prepare('SELECT path, account, name, special, server_count AS server, local_count AS local, last_sync AS lastSync FROM folders ORDER BY account, path')
      .all();
    const labels = db.prepare('SELECT id, name, color FROM st.labels ORDER BY name COLLATE NOCASE').all();
    const account = c.req.query('account') ?? 'all';
    return c.json({
      sync: s,
      accounts,
      name: main?.name ?? '',
      firstDownloadDone: getMeta(db, 'first_download_done') === '1',
      counts: counts(db, account),
      folders,
      labels,
      spamFilter: trainingSize(db),
    });
  });

  /** Looks for new mail now, and answers once it's here (`checked: false`: the provider didn't answer in time). */
  app.post('/api/sync', async (c) => {
    return c.json({ ok: true, checked: (await opts.accounts?.checkNow()) ?? true });
  });

  /** An account's settings: keep the last N days (null = everything), notifications, which folders. */
  app.patch('/api/accounts/:id', async (c) => {
    const id = c.req.param('id');
    if (!ACCOUNT_ID.test(id)) return c.json({ error: 'no such account' }, 404);
    const b = (await c.req.json().catch(() => ({}))) as { keepDays?: unknown; notify?: unknown; folders?: unknown };
    const cur = getSetting<Record<string, unknown>>(db, `account:${id}`) ?? {};
    if (b.keepDays === null || (Number.isInteger(b.keepDays) && (b.keepDays as number) >= 1 && (b.keepDays as number) <= 3650)) cur.keepDays = b.keepDays;
    if (typeof b.notify === 'boolean') cur.notify = b.notify;
    if (b.folders === 'all' || b.folders === 'standard') cur.folders = b.folders;
    setSetting(db, `account:${id}`, cur);
    opts.accounts?.wake(id);
    return c.json(accountSettings(db, id));
  });

  // ── Messages ──
  app.get('/api/messages', (c) => {
    const view = c.req.query('view') ?? 'inbox';
    if (!(VIEWS as readonly string[]).includes(view) && !/^(folder|label|spam):./.test(view)) return c.json({ error: 'no such view' }, 400);
    try {
      const t = performance.now();
      const res = list(db, { view, q: c.req.query('q'), cursor: c.req.query('cursor'), limit: Number(c.req.query('limit') ?? 50), account: c.req.query('account') });
      return c.json({ ...res, ms: Math.round((performance.now() - t) * 10) / 10 });
    } catch (e) {
      // A search the index can't read (stray quotes, say) finds nothing rather than failing.
      if (/fts5|MATCH/i.test((e as Error).message)) return c.json({ items: [], cursor: null, error: 'search' });
      throw e;
    }
  });

  app.get('/api/messages/:id', async (c) => {
    const id = Number(c.req.param('id'));
    const msg = await full(db, id);
    if (!msg) return c.json({ error: 'no such message' }, 404);
    const p = await parsed(db, id);
    return c.json({ ...msg, remoteImages: p?.html ? remoteImages(p.html) : 0, conversation: thread(db, id) });
  });

  app.get('/api/messages/:id/html', async (c) => {
    const id = Number(c.req.param('id'));
    const raw = readSource(db, id);
    const p = await parsed(db, id);
    if (!raw || !p?.html) return c.text('', 404);
    const html = renderHtml(await withInlineImages(p, raw), { images: c.req.query('images') === '1' });
    return c.text(html, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
  });

  app.get('/api/messages/:id/attachments/:n', async (c) => {
    const id = Number(c.req.param('id'));
    const n = Number(c.req.param('n'));
    const raw = readSource(db, id);
    if (!raw) return c.text('not found', 404);
    const { default: PostalMime } = await import('postal-mime');
    const email = await PostalMime.parse(raw, { attachmentEncoding: 'arraybuffer' });
    const a = email.attachments[n];
    if (!a) return c.text('not found', 404);
    const name = (a.filename ?? 'attachment').replace(/["\\\r\n]/g, '_');
    const type = a.mimeType || 'application/octet-stream';
    const inline = !!c.req.query('inline') && opensInTab(type);
    return c.body(new Uint8Array(a.content as ArrayBuffer), 200, {
      'Content-Type': c.req.query('inline') && !inline ? 'application/octet-stream' : type,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${name}"; filename*=UTF-8''${encodeURIComponent(a.filename ?? 'attachment')}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    });
  });

  app.get('/api/messages/:id/sender', async (c) => {
    const id = Number(c.req.param('id'));
    const raw = readSource(db, id);
    if (!raw) return c.json({ error: 'no such message' }, 404);
    return c.json(senderReport(db, id, raw, await parseMessage(raw)));
  });

  app.get('/api/messages/:id/source', (c) => {
    const raw = readSource(db, Number(c.req.param('id')));
    if (!raw) return c.text('not found', 404);
    return c.body(new Uint8Array(raw), 200, { 'Content-Type': 'text/plain; charset=utf-8' });
  });

  app.post('/api/actions', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { ids?: unknown; action?: unknown; label?: unknown };
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is number => Number.isInteger(x)).slice(0, 5000) : [];
    if (!ACTIONS.includes(body.action as Action)) return c.json({ error: 'unknown action' }, 400);
    const n = await act(db, ids, body.action as Action, typeof body.label === 'number' ? body.label : undefined);
    if (body.action === 'read' || body.action === 'unread' || body.action === 'star' || body.action === 'unstar') opts.accounts?.wake();
    return c.json({ changed: n, items: ids.map((id) => row(db, id)).filter(Boolean) });
  });

  app.post('/api/views/spam/empty', async (c) => c.json({ changed: await emptyView(db, 'spam') }));

  app.post('/api/images/allow', async (c) => {
    const { addr } = (await c.req.json().catch(() => ({}))) as { addr?: unknown };
    if (typeof addr !== 'string' || !addr.includes('@')) return c.json({ error: 'which sender?' }, 400);
    db.prepare('INSERT OR IGNORE INTO st.image_senders (addr) VALUES (?)').run(addr.toLowerCase());
    return c.json({ ok: true });
  });

  // ── Labels ──
  app.post('/api/labels', async (c) => {
    const { name, color } = (await c.req.json().catch(() => ({}))) as { name?: unknown; color?: unknown };
    if (typeof name !== 'string' || !name.trim()) return c.json({ error: 'name it' }, 400);
    const n = (db.prepare('SELECT COUNT(*) AS n FROM st.labels').get() as { n: number }).n;
    const col = typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? color : LABEL_COLORS[n % LABEL_COLORS.length];
    try {
      const r = db.prepare('INSERT INTO st.labels (name, color, created_at) VALUES (?, ?, ?)').run(name.trim().slice(0, 40), col, Date.now());
      return c.json({ id: Number(r.lastInsertRowid), name: name.trim(), color: col });
    } catch {
      return c.json({ error: 'There is already a label with that name.' }, 409);
    }
  });

  app.patch('/api/labels/:id', async (c) => {
    const { name, color } = (await c.req.json().catch(() => ({}))) as { name?: unknown; color?: unknown };
    const id = Number(c.req.param('id'));
    if (typeof name === 'string' && name.trim()) db.prepare('UPDATE st.labels SET name = ? WHERE id = ?').run(name.trim().slice(0, 40), id);
    if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) db.prepare('UPDATE st.labels SET color = ? WHERE id = ?').run(color, id);
    return c.json({ ok: true });
  });

  app.delete('/api/labels/:id', (c) => {
    const id = Number(c.req.param('id'));
    db.prepare('DELETE FROM st.msg_labels WHERE label_id = ?').run(id);
    db.prepare('DELETE FROM st.rules WHERE label_id = ?').run(id);
    db.prepare('DELETE FROM st.labels WHERE id = ?').run(id);
    return c.body(null, 204);
  });

  // ── Rules ──
  app.get('/api/rules', (c) => {
    const rules = listRules(db).map((r) => ({ ...r, matches: ruleMatches(db, r) }));
    return c.json({ rules });
  });

  app.post('/api/rules', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as Partial<Rule>;
    const actions = ['spam', 'notspam', 'archive', 'label'];
    const fields = ['from', 'domain', 'subject', 'text', 'to'];
    if (!actions.includes(b.action as string) || !fields.includes(b.field as string) || typeof b.value !== 'string' || !b.value.trim()) {
      return c.json({ error: 'A rule needs an action, a field and a value.' }, 400);
    }
    if (b.action === 'label' && !b.labelId) return c.json({ error: 'Which label?' }, 400);
    // A rule about the same thing replaces the old one (say "spam from x" after "never spam from x").
    db.prepare('DELETE FROM st.rules WHERE field = ? AND lower(value) = lower(?) AND action IN (?, ?)').run(
      b.field!,
      b.value.trim(),
      b.action === 'spam' || b.action === 'notspam' ? 'spam' : b.action!,
      b.action === 'spam' || b.action === 'notspam' ? 'notspam' : b.action!,
    );
    const r = db
      .prepare('INSERT INTO st.rules (action, field, value, label_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(b.action!, b.field!, b.value.trim().toLowerCase(), b.labelId ?? null, Date.now());
    const id = Number(r.lastInsertRowid);
    if (b.action === 'spam' || b.action === 'notspam') applySpamRules(db);
    else applyRuleToExisting(db, id);
    return c.json({ id });
  });

  app.delete('/api/rules/:id', (c) => {
    db.prepare('DELETE FROM st.rules WHERE id = ?').run(Number(c.req.param('id')));
    applySpamRules(db);
    return c.body(null, 204);
  });

  /**
   * The Spam filters page: how many messages each reason hides (or, for never-spam rules, keeps
   * out of Spam), so you can check nothing important is caught. The lists are /api/messages views.
   */
  app.get('/api/spam/summary', (c) => {
    const count = (where: string, params: (string | number)[] = []) =>
      (db.prepare(`SELECT COUNT(*) AS n FROM messages m LEFT JOIN folders f ON f.path = m.folder LEFT JOIN st.msg_state s ON s.key = m.key
        WHERE ${where} AND s.deleted_at IS NULL AND COALESCE(f.special, '') != '\\Trash'`).get(...params) as { n: number }).n;
    const reasons = Object.fromEntries(Object.entries(SPAM_REASONS).map(([k, w]) => [k, count(w)]));
    const rules = listRules(db).map((r) => {
      if (r.action !== 'spam' && r.action !== 'notspam') return { ...r, count: ruleMatches(db, r) };
      const w = ruleWhere(r);
      return { ...r, count: count(`s.spam IS NULL AND m.rule_spam = ${r.action === 'spam' ? 1 : 0} AND ${w.sql}`, w.params) };
    });
    return c.json({ reasons, rules, filter: { ...trainingSize(db), threshold: SPAM_THRESHOLD } });
  });

  // ── Contacts (for the To field) ──
  app.get('/api/contacts', (c) => {
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    if (!q) return c.json([]);
    const like = `%${q.replace(/[%_]/g, '')}%`;
    const rows = db
      .prepare(
        `SELECT addr, name FROM contacts WHERE (addr LIKE ? OR lower(name) LIKE ?)
         ORDER BY (addr LIKE ? OR lower(name) LIKE ?) DESC, score DESC, last DESC LIMIT 8`,
      )
      .all(like, like, `${q}%`, `${q}%`);
    return c.json(rows);
  });

  // ── Drafts ──
  app.get('/api/drafts', (c) => {
    const rows = db.prepare('SELECT id, data, updated_at FROM st.drafts ORDER BY updated_at DESC').all() as { id: string; data: string; updated_at: number }[];
    return c.json(rows.map((r) => ({ ...JSON.parse(r.data), id: r.id, updatedAt: r.updated_at })));
  });

  /**
   * Whether another window has saved a draft since the version (`base`, its updatedAt) this one started from. Then this
   * one may not replace or delete it. The same window may always go on: it doesn't know the version of a save whose
   * answer got lost. A page from before this sends no base, and may do anything.
   */
  const changedElsewhere = (id: string, base: unknown, window: unknown): boolean => {
    if (base == null) return false;
    const now = db.prepare('SELECT data, updated_at FROM st.drafts WHERE id = ?').get(id) as { data: string; updated_at: number } | undefined;
    return !!now && now.updated_at !== Number(base) && JSON.parse(now.data).window !== window;
  };

  app.put('/api/drafts/:id', async (c) => {
    const id = c.req.param('id');
    if (!/^[\w-]{8,64}$/.test(id)) return c.json({ error: 'bad id' }, 400);
    const data = await c.req.json().catch(() => null);
    if (!data || typeof data !== 'object') return c.json({ error: 'bad draft' }, 400);
    const json = JSON.stringify(data);
    if (json.length > 1_000_000) return c.json({ error: 'too big' }, 413);
    if (changedElsewhere(id, c.req.query('base'), data.window)) return c.json({ error: 'It was changed somewhere else.' }, 409);
    const updatedAt = Date.now();
    db.prepare('INSERT INTO st.drafts (id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at').run(
      id,
      json,
      updatedAt,
    );
    return c.json({ ok: true, updatedAt });
  });

  app.delete('/api/drafts/:id', (c) => {
    const id = c.req.param('id');
    if (!changedElsewhere(id, c.req.query('base'), c.req.query('window'))) db.prepare('DELETE FROM st.drafts WHERE id = ?').run(id);
    return c.body(null, 204);
  });

  // ── Sending ──
  /**
   * What each compose window sent, so that the same message asked for again (a double tap, or Send once more because the
   * answer got lost) gets the first answer instead of going out twice. Changed in any way, it's a new message.
   * Only in memory: if the server restarts between the two, it can't know, and the message goes out again.
   */
  const sends = new Map<string, ReturnType<Sender>>();
  const REMEMBER_SENDS = 500;
  app.post('/api/send', async (c) => {
    const askedAt = Date.now();
    const form = await c.req.formData().catch(() => null);
    if (!form) return c.json({ error: 'expected a form' }, 400);
    const accountId = String(form.get('account') || 'main');
    const acct = opts.accounts?.account(accountId);
    if (!acct) return c.json({ error: 'That mail account is not set up.' }, 409);
    const files = form.getAll('file').filter((f): f is File => typeof f !== 'string');
    let total = 0;
    const attachments: Outgoing['attachments'] = [];
    for (const f of files) {
      total += f.size;
      if (total > MAX_UPLOAD) return c.json({ error: 'Attachments can be 25 MB in all.' }, 413);
      attachments.push({ filename: f.name, contentType: f.type || 'application/octet-stream', content: Buffer.from(await f.arrayBuffer()) });
    }
    // Forwarding: the original's attachments go along.
    const forwardId = Number(form.get('forwardId'));
    if (forwardId) {
      const raw = readSource(db, forwardId);
      const p = await parsed(db, forwardId);
      if (raw && p) {
        const { default: PostalMime } = await import('postal-mime');
        const email = await PostalMime.parse(raw, { attachmentEncoding: 'arraybuffer' });
        const keep = new Set(realAttachments(p).map((a) => p.attachments.indexOf(a)));
        email.attachments.forEach((a, i) => {
          if (!keep.has(i)) return;
          total += (a.content as ArrayBuffer).byteLength;
          attachments.push({ filename: a.filename ?? 'attachment', contentType: a.mimeType, content: Buffer.from(a.content as ArrayBuffer) });
        });
        if (total > MAX_UPLOAD) return c.json({ error: 'Attachments can be 25 MB in all.' }, 413);
      }
    }
    const people = (k: string) => readRecipients(String(form.get(k) ?? ''));
    const msg: Outgoing = {
      to: people('to'),
      cc: people('cc'),
      bcc: people('bcc'),
      subject: String(form.get('subject') ?? ''),
      text: String(form.get('text') ?? ''),
      inReplyTo: (form.get('inReplyTo') as string) || null,
      references: (form.get('references') as string) || null,
      attachments,
    };
    const everyone = [...msg.to, ...msg.cc, ...msg.bcc];
    if (!everyone.length) return c.json({ error: 'Who is it to?' }, 400);
    const bad = everyone.find((a) => !isAddress(a.address));
    if (bad) return c.json({ error: `"${bad.address}" isn't an email address.` }, 400);
    const draft = form.get('draftId');
    const replyTo = Number(form.get('replyToId'));
    const sendOnce = async () => {
      const res = await send(acct, msg);
      // It's out: whatever goes wrong from here on, the answer mustn't be "not sent".
      try {
        const r = replyTo
          ? (db.prepare('SELECT folder, uidvalidity, uid FROM messages WHERE id = ?').get(replyTo) as { folder: string; uidvalidity: number; uid: number } | undefined)
          : undefined;
        if (r) {
          db.prepare('UPDATE messages SET answered = 1 WHERE id = ?').run(replyTo);
          db.prepare('INSERT INTO pending (folder, uidvalidity, uid, flag, value, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(r.folder, r.uidvalidity, r.uid, '\\Answered', Date.now());
        }
        for (const { address } of everyone) {
          db.prepare(`INSERT INTO contacts (addr, score, last) VALUES (?, 5, ?) ON CONFLICT (addr) DO UPDATE SET score = score + 5, last = excluded.last`).run(address.toLowerCase(), Date.now());
        }
      } catch (e) {
        console.error('after sending:', e);
      }
      setTimeout(() => opts.accounts?.wake(accountId), 3000);
      return res;
    };
    let sending: ReturnType<Sender>;
    if (typeof draft === 'string' && draft) {
      const hash = createHash('sha256').update(JSON.stringify([draft, accountId, { ...msg, attachments: attachments.map((a) => [a.filename, a.contentType, a.content.length]) }]));
      for (const a of attachments) hash.update(a.content);
      const key = hash.digest('hex');
      const before = sends.get(key);
      sending = before ?? sendOnce();
      if (!before) {
        sends.set(key, sending);
        sending.catch(() => sends.delete(key)); // it didn't go out: trying again is right
        if (sends.size > REMEMBER_SENDS) sends.delete(sends.keys().next().value!);
      }
    } else sending = sendOnce();
    try {
      const res = await sending;
      try {
        if (typeof draft === 'string' && !changedElsewhere(draft, form.get('draftBase'), form.get('window'))) {
          db.prepare('DELETE FROM st.drafts WHERE id = ? AND updated_at <= ?').run(draft, askedAt); // not what was written since
        }
      } catch (e) {
        console.error('after sending:', e);
      }
      return c.json({ ok: true, messageId: res.messageId });
    } catch (e) {
      return c.json({ error: `Not sent: ${(e as Error).message}` }, 502);
    }
  });

  // ── Notifications ──
  app.get('/api/push/key', (c) => c.json({ key: vapidKeys(db).publicKey }));
  app.post('/api/push/subscribe', async (c) => {
    const sub = (await c.req.json().catch(() => null)) as { endpoint?: string; keys?: { p256dh: string; auth: string } } | null;
    if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) return c.json({ error: 'bad subscription' }, 400);
    subscribe(db, c.get('client').id, sub as { endpoint: string; keys: { p256dh: string; auth: string } });
    return c.json({ ok: true });
  });
  app.post('/api/push/unsubscribe', async (c) => {
    const { endpoint } = (await c.req.json().catch(() => ({}))) as { endpoint?: string };
    if (endpoint) unsubscribe(db, endpoint);
    return c.json({ ok: true });
  });

  // ── Devices ──
  app.get('/api/clients', (c) => {
    const me = c.get('client').id;
    return c.json(listClients(db).map((d) => ({ ...d, current: d.id === me })));
  });
  app.delete('/api/clients/:id', (c) => {
    const id = Number(c.req.param('id'));
    if (!removeClient(db, id)) return c.json({ error: 'no such device' }, 404);
    return c.body(null, 204);
  });

  app.onError((e, c) => {
    console.error(e);
    return c.json({ error: e.message }, 500);
  });

  return app;
}

function ruleMatches(db: DB, r: Rule): number {
  try {
    const w = ruleWhere(r);
    return (db.prepare(`SELECT COUNT(*) AS n FROM messages m WHERE ${w.sql}`).get(...w.params) as { n: number }).n;
  } catch {
    return 0;
  }
}

/** Archive and label rules apply to mail that's already here, too. */
function applyRuleToExisting(db: DB, ruleId: number): void {
  const ids = (db.prepare('SELECT id FROM messages').all() as { id: number }[]).map((r) => r.id);
  const rules = listRules(db);
  const keep = rules.filter((r) => r.id === ruleId);
  // applyFilingRules applies every filing rule; run it with just this one.
  for (let i = 0; i < ids.length; i += 5000) {
    const chunk = ids.slice(i, i + 5000);
    applyFilingRulesWith(db, chunk, keep);
  }
}
