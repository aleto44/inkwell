// The service worker (src/web/sw.js) as it is, with the browser around it stood in for.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

type Asked = { url: string; method?: string; mode?: string; cache?: string };

function worker(network: (r: Asked) => Promise<string>) {
  const on: Record<string, (e: object) => void> = {};
  const stored = new Map<string, Map<string, string>>();
  const path = (r: string | Asked) => new URL(typeof r === 'string' ? r : r.url, 'https://inkwell.example').pathname;
  const source = readFileSync(new URL('../src/web/sw.js', import.meta.url), 'utf8').replace("'__VERSION__'", "'v1'").replace('__PRECACHE__', "['/', '/assets/app.js']");
  runInNewContext(source, {
    URL,
    location: { origin: 'https://inkwell.example' },
    self: { addEventListener: (type: string, fn: (e: object) => void) => (on[type] = fn), skipWaiting: async () => {}, clients: { claim: async () => {} } },
    Request: class { url: string; cache?: string; constructor(url: string, init: { cache?: string }) { this.url = url; this.cache = init?.cache; } },
    fetch: network,
    caches: {
      open: async (name: string) => {
        const c = stored.get(name) ?? new Map<string, string>();
        stored.set(name, c);
        return { addAll: async (files: (string | Asked)[]) => { for (const f of files) c.set(path(f), await network(typeof f === 'string' ? { url: f } : f)); } };
      },
      match: async (r: string | Asked) => [...stored.values()].map((c) => c.get(path(r))).find((x) => x),
      keys: async () => [...stored.keys()],
      delete: async (name: string) => stored.delete(name),
    },
  });
  return {
    install: () => { let done: unknown; on.install({ waitUntil: (p: unknown) => (done = p) }); return done; },
    /** What the page gets; 'waiting' when nothing has come after a moment. */
    get: (url: string, mode = 'navigate') => {
      let answer: Promise<string> | string = 'left to the browser';
      on.fetch({ request: { url: `https://inkwell.example${url}`, method: 'GET', mode }, respondWith: (p: Promise<string>) => (answer = p) });
      return Promise.race([answer, new Promise((r) => setTimeout(r, 200, 'waiting'))]);
    },
  };
}

test('service worker: the app opens from the device at once, whatever the connection does', async () => {
  let network = async (r: Asked) => `server ${r.url}`;
  const asked: Asked[] = [];
  const sw = worker((r) => (asked.push(r), network(r)));
  assert.equal(await sw.get('/'), 'server https://inkwell.example/', 'not saved yet: from the server');
  asked.length = 0;
  await sw.install();
  const saved = asked.map((r) => [r.url, r.cache]);
  for (const [what, answer] of [
    ['hangs', () => new Promise<string>(() => {})],
    ['is restarting', async () => '502 Bad Gateway'],
    ['is out of reach', async () => { throw new TypeError('Failed to fetch'); }],
  ] as const) {
    network = answer;
    assert.equal(await sw.get('/'), 'server /', `the server ${what}`);
    assert.equal(await sw.get('/m/123'), 'server /', `the server ${what}, on a message`);
  }
  assert.equal(await sw.get('/api/status', 'cors'), 'left to the browser', 'mail always comes from the server');
  assert.deepEqual(saved, [['/', 'reload'], ['/assets/app.js', 'reload']], "saved fresh, not from the browser's cache");
});
