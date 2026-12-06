// New-mail notifications on the phone (Web Push). The browser's push service (Google's, for
// Chrome on Android) carries them; the content is encrypted for the device, so it can't read it.

import * as webpush from 'web-push';
import type { DB } from './db.ts';
import { getSetting, setSetting } from './db.ts';

interface Keys {
  publicKey: string;
  privateKey: string;
}

export function vapidKeys(db: DB): Keys {
  let keys = getSetting<Keys>(db, 'vapid');
  if (!keys) {
    keys = webpush.generateVAPIDKeys();
    setSetting(db, 'vapid', keys);
  }
  return keys;
}

export function subscribe(db: DB, clientId: number, sub: { endpoint: string; keys: { p256dh: string; auth: string } }): void {
  db.prepare(
    `INSERT INTO st.push_subs (endpoint, client_id, data, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (endpoint) DO UPDATE SET client_id = excluded.client_id, data = excluded.data`,
  ).run(sub.endpoint, clientId, JSON.stringify(sub), Date.now());
}

export function unsubscribe(db: DB, endpoint: string): void {
  db.prepare('DELETE FROM st.push_subs WHERE endpoint = ?').run(endpoint);
}

export interface Notice {
  title: string;
  body: string;
  tag: string;
  url: string;
  count: number;
}

export async function notifyAll(db: DB, notice: Notice, log: (m: string) => void = console.log): Promise<void> {
  const subs = db.prepare('SELECT endpoint, data FROM st.push_subs').all() as { endpoint: string; data: string }[];
  if (!subs.length) return;
  const keys = vapidKeys(db);
  const vapidDetails = { subject: 'https://github.com/aleto44/inkwell', publicKey: keys.publicKey, privateKey: keys.privateKey };
  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification(JSON.parse(s.data), JSON.stringify(notice), { TTL: 6 * 3600, urgency: 'normal', vapidDetails });
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) unsubscribe(db, s.endpoint); // the device dropped it
        else log(`push failed (${code ?? (e as Error).message})`);
      }
    }),
  );
}
