// Paired devices. A device pairs once with a one-time code made on the server (`pairing-code`)
// and gets a token; only the token's hash is stored.

import { createHash, randomBytes } from 'node:crypto';
import type { DB } from './db.ts';
import { tx } from './db.ts';

const hash = (t: string) => createHash('sha256').update(t).digest('hex');

export function addClient(db: DB, name: string): string {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO st.clients (token_hash, name, created_at) VALUES (?, ?, ?)').run(hash(token), name, Date.now());
  return token;
}

export function checkToken(db: DB, token: string): { id: number; name: string } | null {
  const h = hash(token);
  const row = db.prepare('SELECT id, name, last_seen FROM st.clients WHERE token_hash = ?').get(h) as
    | { id: number; name: string; last_seen: number | null }
    | undefined;
  if (!row) return null;
  if (!row.last_seen || Date.now() - row.last_seen > 60_000) db.prepare('UPDATE st.clients SET last_seen = ? WHERE id = ?').run(Date.now(), row.id);
  return { id: row.id, name: row.name };
}

export function pairingCode(db: DB, minutes = 15): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const code = Array.from(randomBytes(8), (b) => alphabet[b % alphabet.length]).join('');
  db.prepare('DELETE FROM st.pairing_codes WHERE expires_at < ?').run(Date.now());
  db.prepare('INSERT INTO st.pairing_codes (code, expires_at) VALUES (?, ?)').run(code, Date.now() + minutes * 60_000);
  return code;
}

export function redeem(db: DB, code: string, name: string): string | null {
  const c = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return tx(db, () => {
    const row = db.prepare('SELECT expires_at FROM st.pairing_codes WHERE code = ?').get(c) as { expires_at: number } | undefined;
    if (!row) return null;
    db.prepare('DELETE FROM st.pairing_codes WHERE code = ?').run(c);
    if (row.expires_at < Date.now()) return null;
    return addClient(db, name);
  });
}

export function listClients(db: DB): { id: number; name: string; createdAt: number; lastSeen: number | null }[] {
  return (db.prepare('SELECT id, name, created_at, last_seen FROM st.clients ORDER BY created_at').all() as Record<string, number | string | null>[]).map((c) => ({
    id: c.id as number,
    name: c.name as string,
    createdAt: c.created_at as number,
    lastSeen: c.last_seen as number | null,
  }));
}

export function removeClient(db: DB, id: number): boolean {
  db.prepare('DELETE FROM st.push_subs WHERE client_id = ?').run(id);
  return db.prepare('DELETE FROM st.clients WHERE id = ?').run(id).changes > 0;
}
