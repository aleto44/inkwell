// The server and its command line.
//
//   serve         [--data DIR] [--port 8785] [--web DIR] [--account FILE]   run it
//   pairing-code                       one-time code to pair a device (15 minutes)
//   add-client NAME                    a token for a new device (shown once)
//   clients / remove-client ID|NAME    paired devices
//   backup PATH                        consistent copy of state.db (what backups take)
//   search QUERY                       search from the command line (and time it)
//   stats                              what's stored
//   import PATH [--dry-run]            import an mbox file, a folder of .eml files, or a folder of those
//                                      (Yahoo's data download: mail older than what its IMAP shows)
//   remove-account NAME                delete another account's local copy (delete its secrets/accounts/NAME.env too)
//   demo                               fill an empty data folder with made-up mail (screenshots, development)

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createApp } from './app.ts';
import { backupState, getMeta, openDb } from './db.ts';
import { addClient, listClients, pairingCode, removeClient } from './clients.ts';
import { Accounts } from './accounts.ts';
import { list, row } from './mailbox.ts';
import { notifyAll } from './push.ts';
import { seedDemo } from './demo.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string', default: process.env.INKWELL_DATA ?? 'data' },
    port: { type: 'string', default: process.env.INKWELL_PORT ?? '8785' },
    web: { type: 'string' },
    account: { type: 'string', default: process.env.INKWELL_ACCOUNT_FILE ?? '/secrets/account.env' },
    'no-sync': { type: 'boolean', default: false },
    'imap-port': { type: 'string' },
    insecure: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
  },
});

const [command, ...args] = positionals;

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

const db = () => {
  mkdirSync(values.data!, { recursive: true });
  return openDb(values.data!);
};

switch (command) {
  case 'serve': {
    const d = db();
    const accounts = new Accounts(d, {
      mainFile: values.account!,
      statusDir: values.data!,
      connect: values['imap-port'] ? { port: Number(values['imap-port']), secure: !values.insecure, tlsRejectUnauthorized: !values.insecure } : undefined,
      onNewMail: (ids, accountId) => {
        const items = ids.map((id) => row(d, id)).filter((x) => x != null);
        if (!items.length) return;
        const first = items[0]!;
        const tagged = (t: string) => (accountId === 'main' ? t : `${t} · ${accounts.account(accountId)?.address ?? accountId}`);
        const notice =
          items.length === 1
            ? { title: tagged(first.from.name || first.from.addr), body: first.subject || '(no subject)', tag: `m${first.id}`, url: `/m/${first.id}`, count: 1 }
            : { title: tagged(`${items.length} new messages`), body: items.slice(0, 4).map((i) => `${i!.from.name || i!.from.addr}: ${i!.subject}`).join('\n'), tag: `new-mail-${accountId}`, url: '/', count: items.length };
        notifyAll(d, notice).catch((e) => console.error('push:', e));
      },
    });
    const app = createApp(d, {
      accounts,
      version: {
        commit: process.env.INKWELL_COMMIT ?? '',
        subject: process.env.INKWELL_SUBJECT ?? '',
        deployedAt: process.env.INKWELL_DEPLOYED_AT ?? '',
        ui: process.env.INKWELL_UI ?? 'dev',
      },
    });
    if (values.web) {
      app.use('/*', serveStatic({ root: values.web }));
      app.get('/*', serveStatic({ root: values.web, path: 'index.html' }));
    }
    const port = Number(values.port);
    serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, () => console.log(`inkwell on :${port}, data in ${values.data}`));
    if (!values['no-sync']) accounts.start();
    const stop = () => {
      accounts.stop();
      d.close();
      process.exit(0);
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    break;
  }
  case 'pairing-code':
    console.log(pairingCode(db()));
    console.log('Enter it in the app within 15 minutes. It works once.');
    break;
  case 'add-client':
    if (!args[0]) fail('usage: add-client NAME');
    console.log(addClient(db(), args[0]));
    break;
  case 'clients':
    for (const c of listClients(db())) {
      console.log(`${c.id}\t${c.name}\tpaired ${new Date(c.createdAt).toISOString()}\tlast seen ${c.lastSeen ? new Date(c.lastSeen).toISOString() : 'never'}`);
    }
    break;
  case 'remove-client': {
    const d = db();
    const m = listClients(d).filter((c) => String(c.id) === args[0] || c.name === args[0]);
    if (m.length !== 1) fail(m.length ? `${m.length} devices are named "${args[0]}"; use the id` : `no device ${args[0]}`);
    removeClient(d, m[0].id);
    console.log(`removed ${m[0].id} ${m[0].name}`);
    break;
  }
  case 'backup':
    if (!args[0]) fail('usage: backup PATH');
    backupState(db(), args[0]);
    console.log(`wrote ${args[0]}`);
    break;
  case 'search': {
    const d = db();
    const t = performance.now();
    const res = list(d, { view: 'anywhere', q: args.join(' '), limit: 20 });
    const ms = performance.now() - t;
    for (const i of res.items) console.log(`${new Date(i.date).toISOString().slice(0, 10)}  ${(i.from.name || i.from.addr).slice(0, 28).padEnd(28)}  ${i.subject.slice(0, 70)}`);
    console.log(`${res.items.length}${res.cursor ? '+' : ''} results in ${ms.toFixed(1)} ms`);
    break;
  }
  case 'stats': {
    const d = db();
    const n = (sql: string) => (d.prepare(sql).get() as { n: number }).n;
    console.log(`messages: ${n('SELECT COUNT(*) AS n FROM messages')}`);
    console.log(`stored source: ${(n('SELECT COALESCE(SUM(length(raw)), 0) AS n FROM sources') / 1e6).toFixed(1)} MB compressed`);
    for (const f of d.prepare('SELECT path, special, server_count, local_count FROM folders ORDER BY path').all() as Record<string, unknown>[]) {
      console.log(`  ${String(f.path).padEnd(24)} ${String(f.special ?? '').padEnd(9)} ${f.local_count}/${f.server_count}`);
    }
    console.log(`first download done: ${getMeta(d, 'first_download_done') === '1' ? 'yes' : 'no'}`);
    console.log(`deleted here: ${n('SELECT COUNT(*) AS n FROM st.msg_state WHERE deleted_at IS NOT NULL')}, archived: ${n('SELECT COUNT(*) AS n FROM st.msg_state WHERE archived_at IS NOT NULL')}, marked spam: ${n('SELECT COUNT(*) AS n FROM st.msg_state WHERE spam = 1')}`);
    console.log(`rules: ${n('SELECT COUNT(*) AS n FROM st.rules')}, labels: ${n('SELECT COUNT(*) AS n FROM st.labels')}, devices: ${n('SELECT COUNT(*) AS n FROM st.clients')}`);
    const err = getMeta(d, 'last_error');
    if (err) console.log(`last error: ${err}`);
    break;
  }
  case 'import': {
    if (!args[0]) fail('usage: import PATH [--dry-run]   (an .mbox file, .eml files, or a folder of them)');
    const d = db();
    const self = (await import('./sync.ts')).readAccount(values.account!)?.address ?? '';
    const r = await (await import('./importer.ts')).importPath(d, args[0], { self, dryRun: values['dry-run'] });
    console.log(`${values['dry-run'] ? 'dry run: ' : ''}${r.read.toLocaleString()} messages read, ${r.added.toLocaleString()} ${values['dry-run'] ? 'would be added' : 'added'}, ${r.skipped.toLocaleString()} already here${r.failed ? `, ${r.failed} unreadable` : ''}`);
    break;
  }
  case 'remove-account': {
    const id = args[0];
    if (!id || id === 'main') fail('usage: remove-account NAME   (not the main account)');
    const d = db();
    const ids = (d.prepare('SELECT id FROM messages WHERE account = ?').all(id) as { id: number }[]).map((r) => r.id);
    d.exec('BEGIN');
    for (const mid of ids) {
      d.prepare('DELETE FROM search WHERE rowid = ?').run(mid);
      d.prepare('DELETE FROM messages WHERE id = ?').run(mid);
    }
    d.prepare('DELETE FROM folders WHERE account = ?').run(id);
    d.prepare("DELETE FROM meta WHERE key LIKE ? || ':%'").run(id);
    d.prepare('DELETE FROM st.settings WHERE key = ?').run(`account:${id}`);
    d.exec('COMMIT');
    console.log(`removed ${ids.length} messages of ${id} from this copy (the provider keeps them). Delete secrets/accounts/${id}.env too, or it downloads again.`);
    break;
  }
  case 'demo': {
    const d = db();
    if ((d.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n > 0) fail('this data folder already has mail; demo needs an empty one');
    const n = await seedDemo(d);
    console.log(`made ${n} demo messages in ${values.data}`);
    break;
  }
  default:
    fail('commands: serve, pairing-code, add-client NAME, clients, remove-client ID|NAME, backup PATH, search QUERY, stats, import PATH, remove-account NAME, demo');
}
