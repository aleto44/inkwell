// Who really sent a message: everything in its headers that helps tell a real sender from a fake
// one, with a plain-language reading of it (tap the sender in a message to see this).
//
// The mail provider checks every incoming message and writes what it found at the top of the
// headers (Authentication-Results): whether the sending server was allowed to send for the
// address's domain (SPF), whether the domain signed the message (DKIM) and whether the domain in
// the From address is the one that passed (DMARC). Only the topmost such header counts; a sender can
// put fake ones further down.

import type { DB } from './db.ts';
import type { Address, Parsed } from './ingest.ts';
import { redFlags, type RedFlag } from './redflags.ts';

export interface AuthCheck {
  result: string;
  domain: string | null;
}

export interface SenderReport {
  from: Address;
  domain: string;
  /** An address written into the display name that isn't the real one ("support@paypal.com <x@y.ru>"). */
  nameAddr: string | null;
  replyTo: string | null;
  returnPath: string | null;
  sender: string | null;
  to: Address[];
  cc: Address[];
  deliveredTo: string | null;
  auth: { by: string; spf: AuthCheck | null; dkim: AuthCheck[]; dmarc: (AuthCheck & { policy: string | null }) | null } | null;
  server: { host: string | null; ip: string | null } | null;
  messageId: string | null;
  history: { fromAddr: number; firstFromAddr: number | null; fromDomain: number; youWrote: number };
  redFlags: RedFlag[];
  /** The learning filter's score, 0..1. */
  filter: number | null;
  /** What it all adds up to, one sentence each, worst first. */
  notes: { level: 'good' | 'info' | 'warn' | 'bad'; text: string }[];
}

/** The message's headers, unfolded, in order (top first). Names are lower case. */
export function readHeaders(raw: Uint8Array): { name: string; value: string }[] {
  const s = Buffer.from(raw.subarray(0, Math.min(raw.length, 256 * 1024))).toString('latin1');
  const end = s.search(/\r?\n\r?\n/);
  const block = end < 0 ? s : s.slice(0, end);
  const out: { name: string; value: string }[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) out[out.length - 1].value += ' ' + line.trim();
    else {
      const i = line.indexOf(':');
      if (i > 0) out.push({ name: line.slice(0, i).trim().toLowerCase(), value: line.slice(i + 1).trim() });
    }
  }
  return out;
}

export function parseAuthResults(value: string): NonNullable<SenderReport['auth']> {
  const [by, ...parts] = value.split(';');
  const res: NonNullable<SenderReport['auth']> = { by: by.trim().split(/\s+/)[0] ?? '', spf: null, dkim: [], dmarc: null };
  for (const part of parts) {
    const m = part.trim().match(/^(spf|dkim|dmarc)\s*=\s*([a-z]+)\s*(?:\(([^)]*)\))?(.*)$/is);
    if (!m) continue;
    const [, method, result, comment, rest] = m;
    const prop = (k: string) => rest.match(new RegExp(`${k.replace('.', '\\.')}\\s*=\\s*([^\\s;]+)`, 'i'))?.[1] ?? null;
    const r = result.toLowerCase();
    switch (method.toLowerCase()) {
      case 'spf': {
        const d = prop('smtp.mailfrom') ?? prop('smtp.helo');
        res.spf = { result: r, domain: d ? (d.split('@').pop() ?? d).toLowerCase() : null };
        break;
      }
      case 'dkim': {
        const d = prop('header.d') ?? prop('header.i');
        res.dkim.push({ result: r, domain: d ? (d.split('@').pop() ?? d).toLowerCase() : null });
        break;
      }
      case 'dmarc': {
        const p = (comment ?? '').match(/\bp=([a-z]+)/i)?.[1] ?? null;
        res.dmarc = { result: r, domain: prop('header.from')?.toLowerCase() ?? null, policy: p ? p.toLowerCase() : null };
        break;
      }
    }
  }
  return res;
}

const PRIVATE_IP = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fe80:|fc|fd)/i;

/** The server that handed the message to the provider: the first Received with an outside address. */
export function sendingServer(received: string[]): SenderReport['server'] {
  for (const r of received) {
    const from = r.match(/^from\s+(.*?)\s+by\s/is)?.[1];
    if (!from) continue;
    const ips = [...from.matchAll(/\[?((?:\d{1,3}\.){3}\d{1,3}|[0-9a-f]*:[0-9a-f:]+)\]?/gi)].map((m) => m[1]).filter((ip) => ip.includes('.') || ip.length > 4);
    const ip = ips.find((x) => !PRIVATE_IP.test(x)) ?? null;
    if (!ip) continue;
    const named = from.match(/\(EHLO\s+([^)\s]+)\)/i)?.[1] ?? from.match(/\(([a-z0-9.-]+\.[a-z]{2,})\s/i)?.[1] ?? from.split(/\s/)[0];
    return { host: named && named !== ip && /[a-z]/i.test(named) ? named.toLowerCase() : null, ip };
  }
  return null;
}

/** The registrable part of a domain, roughly: mail.paypal.com -> paypal.com, x.co.uk -> x.co.uk. */
function base(domain: string): string {
  const parts = domain.toLowerCase().split('.');
  const two = parts.slice(-2).join('.');
  return parts.length > 2 && /^(co|com|org|net|ac|gov|edu|my|biz|web)\.[a-z]{2}$/.test(two) ? parts.slice(-3).join('.') : two;
}

const sameOrg = (a: string | null, b: string | null) => !!a && !!b && base(a) === base(b);
const addrOf = (v: string | null) => (v ? (v.match(/<([^>]*)>/)?.[1] ?? v).trim().toLowerCase() || null : null);

export function senderReport(db: DB, id: number, raw: Uint8Array, p: Parsed): SenderReport {
  const headers = readHeaders(raw);
  const h = (name: string) => headers.find((x) => x.name === name)?.value ?? null;
  const authValue = h('authentication-results');
  const auth = authValue ? parseAuthResults(authValue) : null;
  const domain = (p.from.addr.split('@')[1] ?? '').toLowerCase();
  const nameAddr = (p.from.name.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/)?.[0] ?? '').toLowerCase().replace(/\.$/, '') || null;
  const row = db.prepare('SELECT auto_spam FROM messages WHERE id = ?').get(id) as { auto_spam: number | null } | undefined;

  const count = (sql: string, ...params: (string | number)[]) => (db.prepare(sql).get(...params) as { n: number; first?: number | null });
  const fromAddr = count('SELECT COUNT(DISTINCT key) AS n, MIN(date) AS first FROM messages WHERE from_addr = ?', p.from.addr);
  const fromDomain = count("SELECT COUNT(DISTINCT key) AS n FROM messages WHERE from_addr LIKE '%@' || ?", domain);
  const youWrote = count(
    `SELECT COUNT(DISTINCT m.key) AS n FROM messages m JOIN folders f ON f.path = m.folder
     WHERE f.special = '\\Sent' AND instr(lower(m.to_json || m.cc_json), ?) > 0`,
    `"${p.from.addr}"`,
  );

  const report: SenderReport = {
    from: p.from,
    domain,
    nameAddr: nameAddr && nameAddr !== p.from.addr.toLowerCase() ? nameAddr : null,
    replyTo: p.replyTo,
    returnPath: addrOf(h('return-path')),
    sender: addrOf(h('sender')),
    to: p.to,
    cc: p.cc,
    deliveredTo: addrOf(h('delivered-to')) ?? h('x-apparently-to')?.split(';')[0].trim().toLowerCase() ?? null,
    auth,
    server: sendingServer(headers.filter((x) => x.name === 'received').map((x) => x.value)),
    messageId: p.messageId,
    history: { fromAddr: fromAddr.n, firstFromAddr: fromAddr.first ?? null, fromDomain: fromDomain.n, youWrote: youWrote.n },
    redFlags: redFlags(p),
    filter: row?.auto_spam ?? null,
    notes: [],
  };
  report.notes = notes(report);
  return report;
}

function notes(r: SenderReport): SenderReport['notes'] {
  const out: SenderReport['notes'] = [];
  const d = r.domain || 'the sender';
  const dmarc = r.auth?.dmarc;
  const dkimOk = r.auth?.dkim.some((k) => k.result === 'pass' && sameOrg(k.domain, r.domain));
  const spfOk = r.auth?.spf?.result === 'pass' && sameOrg(r.auth.spf.domain, r.domain);

  if (r.nameAddr) out.push({ level: 'bad', text: `The name shows ${r.nameAddr}, but it was really sent from ${r.from.addr}.` });
  for (const f of r.redFlags) out.push({ level: 'bad', text: f.label + '.' });

  if (!r.auth) out.push({ level: 'warn', text: "Your provider didn't record any checks on this message, so the address can't be confirmed." });
  else if (dmarc?.result === 'fail') out.push({ level: 'bad', text: `Failed verification: ${d} doesn't vouch for this message, so the address is probably forged.` });
  else if (dmarc?.result === 'pass' || dkimOk)
    out.push({ level: 'good', text: `Verified: it really came from ${d}. That proves the domain, not who is behind it.` });
  else if (spfOk) out.push({ level: 'info', text: `Partly verified: a server allowed to send for ${d} sent it, but ${d} didn't sign it.` });
  else out.push({ level: 'warn', text: `Not verified: nothing confirms ${d} sent this, so the address could be forged.` });

  if (r.replyTo && !sameOrg(r.replyTo.split('@')[1] ?? '', r.domain))
    out.push({ level: 'warn', text: `Replying goes to ${r.replyTo}, not to ${r.from.addr}.` });

  const h = r.history;
  if (h.youWrote > 0) out.push({ level: 'good', text: `You've written to ${r.from.addr} ${times(h.youWrote)}.` });
  if (h.fromAddr <= 1)
    out.push({
      level: 'info',
      text: h.fromDomain > 1 ? `First message from this address (${h.fromDomain - 1} before from others at ${d}).` : `First message you've had from this address or anyone at ${d}.`,
    });
  else out.push({ level: 'info', text: `${h.fromAddr} messages from this address since ${new Date(h.firstFromAddr!).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}.` });

  const order = { bad: 0, warn: 1, good: 2, info: 3 };
  return out.sort((a, b) => order[a.level] - order[b.level]);
}

const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
