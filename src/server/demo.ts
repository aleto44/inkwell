// A made-up mailbox for screenshots and development: `inkwell demo` fills an empty data folder.
// Every person, company and address here is invented (example.com and friends).

import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import type { DB } from './db.ts';
import { tx } from './db.ts';
import { parseMessage, storeMessage } from './ingest.ts';
import { pairingCode } from './clients.ts';
import { setMeta } from './db.ts';

const ME = { name: 'Jordan Lee', address: 'jordan@example.com' };

interface Demo {
  folder: string;
  from: { name: string; address: string };
  to?: { name: string; address: string }[];
  subject: string;
  text?: string;
  html?: string;
  ago: number; // minutes before now
  seen?: boolean;
  flagged?: boolean;
  id?: string;
  replyTo?: string; // id of the message this answers
  files?: { filename: string; content: string; contentType: string }[];
  labels?: string[];
  archived?: boolean;
}

const H = 60;
const D = 24 * H;

const p = (name: string, user: string, domain: string) => ({ name, address: `${user}@${domain}` });
const maya = p('Maya Chen', 'maya', 'chen.example.net');
const jonah = p('Jonah Reyes', 'jonah.reyes', 'example.org');
const priya = p('Priya Natarajan', 'priya', 'fieldnotes.example');
const sam = p('Sam Okafor', 'sam', 'okafor.example.com');
const elena = p('Elena Petrova', 'elena.p', 'example.net');
const mom = p('Mom', 'linda.lee', 'example.com');
const northwind = p('Northwind Air', 'trips', 'northwind-air.example');
const lumen = p('Lumen Bank', 'alerts', 'lumenbank.example');
const parcel = p('Parcel & Co', 'tracking', 'parcelco.example');
const fernleaf = p('Fernleaf Market', 'orders', 'fernleaf.example');
const cobalt = p('Cobalt Cloud', 'billing', 'cobaltcloud.example');
const ledger = p('The Morning Ledger', 'hello', 'morningledger.example');
const trailhead = p('Trailhead Outfitters', 'news', 'trailhead.example');
const library = p('Riverside Library', 'notices', 'riverside-library.example');
const github = p('Forgehub', 'notifications', 'forgehub.example');
const studio = p('Basil & Ember', 'reservations', 'basilember.example');

const card = (title: string, body: string, accent: string, cta?: string) => `
<div style="background:#f4f4f8;padding:24px 0">
<table align="center" width="560" style="max-width:560px;width:100%;background:#ffffff;border-radius:14px;font-family:Helvetica,Arial,sans-serif;color:#1d1d22" cellpadding="0" cellspacing="0">
<tr><td style="background:${accent};border-radius:14px 14px 0 0;padding:26px 28px;color:#fff;font-size:22px;font-weight:700">${title}</td></tr>
<tr><td style="padding:24px 28px;font-size:15px;line-height:1.6">${body}
${cta ? `<p style="margin:22px 0 4px"><a href="https://example.com/" style="background:${accent};color:#fff;padding:11px 20px;border-radius:999px;text-decoration:none;font-weight:600">${cta}</a></p>` : ''}
<img src="https://img.example.com/pixel.gif" width="1" height="1" alt="">
</td></tr>
<tr><td style="padding:16px 28px 24px;font-size:12px;color:#8a8a99">You're getting this because you have an account with us. <a href="https://example.com/unsubscribe" style="color:#8a8a99">Unsubscribe</a></td></tr>
</table></div>`;

const MESSAGES: Demo[] = [
  {
    folder: 'INBOX', from: maya, subject: 'Cabin weekend — final plan 🌲', ago: 14, id: 'cabin-3', replyTo: 'cabin-2', flagged: true, labels: ['Travel'],
    text: `Okay! Final plan:\n\nFriday: leave at 4, I'll drive. Sam is bringing the kayaks.\nSaturday: the ridge trail in the morning, lake in the afternoon.\nSunday: pancakes and a slow drive home.\n\nI booked the cabin (confirmation attached). Can you grab firewood on the way?\n\n— Maya\n\nOn Tue, Jordan Lee wrote:\n> Count me in. Should I bring the camp stove?`,
    files: [{ filename: 'cabin-confirmation.pdf', content: '%PDF-1.4 demo', contentType: 'application/pdf' }],
  },
  {
    folder: 'INBOX', from: northwind, subject: 'Your flight to Lisbon: check in now', ago: 52, labels: ['Travel'],
    html: card('Time to check in ✈️', `<p>Hi Jordan,</p><p>Flight <b>NW 214</b> to <b>Lisbon (LIS)</b> leaves <b>Thursday at 7:45 PM</b> from Gate B12.</p><table style="width:100%;font-size:14px;margin:12px 0;border-collapse:collapse"><tr><td style="padding:8px 0;color:#8a8a99">Seat</td><td style="text-align:right"><b>14A</b> (window)</td></tr><tr><td style="padding:8px 0;color:#8a8a99">Boarding</td><td style="text-align:right"><b>Group 2 · 7:05 PM</b></td></tr><tr><td style="padding:8px 0;color:#8a8a99">Confirmation</td><td style="text-align:right"><b>QX7P2L</b></td></tr></table>`, '#2563eb', 'Check in'),
  },
  {
    folder: 'INBOX', from: jonah, subject: 'Design review notes + next steps', ago: 2 * H, id: 'review-1',
    text: `Hey Jordan,\n\nThanks for running the review today. Quick notes:\n\n1. The new onboarding flow tested well — 8 of 10 finished without help.\n2. The search page needs the filter chips we talked about.\n3. Dark mode contrast on the settings screen is too low.\n\nCan we pair on the chips Thursday morning?\n\nJonah`,
  },
  {
    folder: 'INBOX', from: lumen, subject: 'Your statement for November is ready', ago: 3 * H, seen: true, labels: ['Receipts'],
    html: card('Your November statement', '<p>Your statement for the account ending in <b>4821</b> is ready to view.</p><p style="font-size:28px;font-weight:700;margin:14px 0">$2,418.60</p><p style="color:#8a8a99">Payment due December 21</p>', '#0f766e', 'View statement'),
  },
  {
    folder: 'INBOX', from: priya, subject: 'Photos from the farmers market 📷', ago: 5 * H,
    text: `Finally edited them! The light was perfect that morning. The one of the peaches is my favorite — want a print?\n\nPriya`,
    files: [
      { filename: 'market-01.jpg', content: 'demo', contentType: 'image/jpeg' },
      { filename: 'market-02.jpg', content: 'demo', contentType: 'image/jpeg' },
      { filename: 'market-03.jpg', content: 'demo', contentType: 'image/jpeg' },
    ],
  },
  {
    folder: 'INBOX', from: parcel, subject: 'Out for delivery: your package arrives today', ago: 7 * H, seen: true,
    html: card('Arriving today 📦', '<p>Your package from <b>Trailhead Outfitters</b> is out for delivery and should arrive <b>by 8 PM</b>.</p><p style="color:#8a8a99">Tracking 1Z 999 AA1 0123 4567 84</p>', '#ea580c', 'Track package'),
  },
  {
    folder: 'INBOX', from: ledger, subject: 'The Morning Ledger: rates, rivers and a very large telescope', ago: 9 * H, seen: true,
    html: card('The Morning Ledger', '<p><b>Good morning.</b> Here\'s what matters today, in five minutes.</p><h3 style="margin:18px 0 6px">1. The rate decision</h3><p>Markets expect a pause. What a pause would mean for mortgages.</p><h3 style="margin:18px 0 6px">2. Rivers are running dry</h3><p>A drought map of the West, and what farmers are planting instead.</p><h3 style="margin:18px 0 6px">3. First light</h3><p>The new telescope\'s first image is in, and it is gorgeous.</p>', '#111827', 'Read the full edition'),
  },
  {
    folder: 'INBOX', from: mom, subject: 'Thanksgiving leftovers recipe', ago: 1 * D + 2 * H, id: 'mom-1', flagged: true, labels: ['Family'],
    text: `Hi honey,\n\nHere's the turkey pot pie recipe you asked for. The trick is a little nutmeg in the sauce and don't skip the egg wash.\n\nCall me this weekend!\n\nLove, Mom`,
  },
  {
    folder: 'INBOX', from: cobalt, subject: 'Invoice #20418 — paid', ago: 1 * D + 6 * H, seen: true, labels: ['Receipts'],
    html: card('Thanks for your payment', '<p>We received <b>$12.00</b> for your Cobalt Cloud plan (Starter, monthly).</p><p style="color:#8a8a99">Invoice #20418 · Card ending 0092</p>', '#4f46e5', 'Download invoice'),
  },
  {
    folder: 'INBOX', from: github, subject: '[inkwell] New issue: Swipe to snooze?', ago: 1 * D + 9 * H, seen: true,
    text: `sam-okafor opened an issue:\n\nWould love a swipe gesture to snooze a message until tomorrow morning. Gmail-style.\n\n— Reply to this email directly or view it on Forgehub.`,
  },
  {
    folder: 'INBOX', from: sam, subject: 'Kayaks are tuned up', ago: 2 * D, seen: true, id: 'kayak-1',
    text: `Both kayaks are ready. I replaced the bungee on the blue one. Bring dry bags if you have them.\n\nSam`,
  },
  {
    folder: 'INBOX', from: studio, subject: 'Your table for 4 is confirmed', ago: 2 * D + 5 * H, seen: true,
    html: card('See you Saturday 🍝', '<p>Your table for <b>4</b> at <b>Basil &amp; Ember</b> is confirmed for <b>Saturday at 7:30 PM</b>.</p><p>Need to change it? Reply to this email.</p>', '#b45309'),
  },
  {
    folder: 'INBOX', from: elena, subject: 'Book club: December pick', ago: 3 * D, seen: true,
    text: `Hi all! The vote is in: December's book is "The Lighthouse at the End of the Map". We'll meet on the 18th at my place. I'll make the mulled cider.\n\nElena`,
  },
  {
    folder: 'INBOX', from: trailhead, subject: '🎿 First snow sale: 30% off shells', ago: 3 * D + 4 * H, seen: true,
    html: card('First snow is here', '<p>Our warmest shells and down jackets are <b>30% off</b> through Sunday.</p>', '#047857', 'Shop the sale'),
  },
  {
    folder: 'INBOX', from: library, subject: 'Your hold is ready: "Braiding Sweetgrass"', ago: 4 * D, seen: true,
    text: `Your hold is ready for pickup at the Riverside branch until December 12.\n\nRiverside Library`,
  },
  {
    folder: 'INBOX', from: fernleaf, subject: 'Your Fernleaf order is on its way', ago: 5 * D, seen: true, labels: ['Receipts'],
    html: card('Groceries on the way 🥕', '<p>12 items · Arriving between <b>5 and 6 PM</b>.</p><p style="color:#8a8a99">Order total $64.18</p>', '#65a30d'),
  },
  // Sent
  { folder: 'Sent', from: ME, to: [maya], subject: 'Re: Cabin weekend', ago: 1 * D + 20 * H, seen: true, id: 'cabin-2', replyTo: 'cabin-1', text: 'Count me in. Should I bring the camp stove?\n\nJ' },
  { folder: 'INBOX', from: maya, subject: 'Cabin weekend?', ago: 2 * D + 3 * H, seen: true, id: 'cabin-1', archived: true, text: `Thinking about the cabin by the lake the weekend after next. You in? Sam has kayaks.\n\nM` },
  { folder: 'Sent', from: ME, to: [jonah], subject: 'Re: Design review notes + next steps', ago: 90, seen: true, replyTo: 'review-1', text: 'Thursday at 10 works. I\'ll bring sketches of the chips.\n\nJordan' },
  { folder: 'Sent', from: ME, to: [mom], subject: 'Re: Thanksgiving leftovers recipe', ago: 20 * H, seen: true, replyTo: 'mom-1', text: 'Thank you! Making it tonight. Talk Sunday ❤️' },
  // Spam (the provider's spam folder)
  { folder: 'Bulk', from: p('Prize Center', 'winner', 'promo-blast.example'), subject: 'CONGRATULATIONS!!! You have been selected', ago: 6 * H, html: card('YOU WON!!!', '<p>Claim your $1,000 gift card now. Offer expires in 24 hours!!!</p>', '#dc2626', 'CLAIM NOW') },
  { folder: 'Bulk', from: p('Crypto Desk', 'profits', 'quickcoin.example'), subject: 'Turn $250 into $12,000 this week', ago: 1 * D + 1 * H, text: 'Our AI trading bot made members 4,700% last month. Limited spots.' },
  { folder: 'Bulk', from: p('Account Security', 'security-alert', 'lumenbank-verify.example'), subject: 'Unusual sign-in: verify your account', ago: 2 * D, text: 'We noticed unusual activity. Verify your account within 12 hours or it will be suspended: http://lumenbank-verify.example/login' },
];

/** Older mail, so search has years to look through. */
function older(): Demo[] {
  const out: Demo[] = [];
  const people = [maya, jonah, priya, sam, elena, mom];
  const shops = [northwind, lumen, parcel, fernleaf, cobalt, trailhead, library, studio];
  const topics = [
    ['Lunch next week?', 'Want to try the new ramen place on 5th? Tuesday or Wednesday works for me.'],
    ['Photos from the trip', 'Uploaded everything to the shared album. The sunset ones came out great.'],
    ['Quick question about the lease', 'Do you remember whether the parking spot was included? Can\'t find the paperwork.'],
    ['Birthday plans 🎂', 'Thinking of a picnic in the park if the weather holds. Bring a frisbee!'],
    ['Recipe you asked for', 'Here it is — the secret is browning the butter first.'],
    ['That article I mentioned', 'The one about sourdough starters living for a hundred years. Fascinating.'],
  ];
  const receipts = [
    ['Your receipt', 'Thanks for your order. Total: $'],
    ['Booking confirmed', 'Your booking is confirmed. Confirmation code '],
    ['Statement available', 'Your monthly statement is ready. Balance $'],
  ];
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 260; i++) {
    const ago = 6 * D + Math.floor(rand() * 4.5 * 365) * D + Math.floor(rand() * D);
    if (rand() < 0.45) {
      const who = people[Math.floor(rand() * people.length)];
      const [s, t] = topics[Math.floor(rand() * topics.length)];
      out.push({ folder: 'INBOX', from: who, subject: s, text: `${t}\n\n${who.name.split(' ')[0]}`, ago, seen: true, archived: rand() < 0.6 });
    } else {
      const shop = shops[Math.floor(rand() * shops.length)];
      const [s, t] = receipts[Math.floor(rand() * receipts.length)];
      const n = (rand() * 300 + 5).toFixed(2);
      out.push({ folder: 'INBOX', from: shop, subject: `${s} — ${shop.name}`, text: `${t}${s.startsWith('Booking') ? 'QX' + Math.floor(rand() * 9e5) : n}\n\n${shop.name}`, ago, seen: true, archived: rand() < 0.7, labels: rand() < 0.3 ? ['Receipts'] : [] });
    }
  }
  return out;
}

async function compose(m: Demo, ids: Map<string, string>, now: number): Promise<Buffer> {
  const messageId = `${m.id ?? Math.random().toString(36).slice(2)}@demo.inkwell.example`;
  if (m.id) ids.set(m.id, messageId);
  const parent = m.replyTo ? ids.get(m.replyTo) : undefined;
  const refs = parent ? [...(parentRefs.get(parent) ?? []), parent] : [];
  parentRefs.set(messageId, refs);
  const mail = new MailComposer({
    from: m.from,
    to: m.to ?? [ME],
    subject: m.subject,
    text: m.text,
    html: m.html,
    date: new Date(now - m.ago * 60_000),
    messageId: `<${messageId}>`,
    inReplyTo: parent ? `<${parent}>` : undefined,
    references: refs.length ? refs.map((r) => `<${r}>`).join(' ') : undefined,
    attachments: m.files,
    headers: m.html ? { 'List-Unsubscribe': '<https://example.com/unsubscribe>' } : undefined,
  });
  return await new Promise((resolve, reject) => mail.compile().build((err: Error | null, buf: Buffer) => (err ? reject(err) : resolve(buf))));
}
const parentRefs = new Map<string, string[]>();

export async function seedDemo(db: DB): Promise<number> {
  const now = Date.now();
  const folders: [string, string, string | null][] = [
    ['INBOX', 'Inbox', '\\Inbox'],
    ['Sent', 'Sent', '\\Sent'],
    ['Bulk', 'Bulk', '\\Junk'],
    ['Trash', 'Trash', '\\Trash'],
    ['Draft', 'Draft', '\\Drafts'],
    ['Archive', 'Archive', '\\Archive'],
  ];
  for (const [path, name, special] of folders) {
    db.prepare('INSERT OR IGNORE INTO folders (path, name, special, uidvalidity, seen_on_server) VALUES (?, ?, ?, 1, 1)').run(path, name, special);
  }
  const labelIds = new Map<string, number>();
  for (const [name, color] of [['Travel', '#3ec7ff'], ['Receipts', '#33d69f'], ['Family', '#ff6b8b']] as const) {
    const r = db.prepare('INSERT INTO st.labels (name, color, created_at) VALUES (?, ?, ?)').run(name, color, now);
    labelIds.set(name, Number(r.lastInsertRowid));
  }
  const all = [...MESSAGES, ...older()];
  // Parents first, so replies can find them.
  const order = [...all].sort((a, b) => b.ago - a.ago);
  const ids = new Map<string, string>();
  const uids = new Map<string, number>();
  let n = 0;
  for (const m of order) {
    const raw = await compose(m, ids, now);
    const parsed = await parseMessage(raw);
    const uid = (uids.get(m.folder) ?? 0) + 1;
    uids.set(m.folder, uid);
    tx(db, () => {
      const id = storeMessage(db, raw, parsed, {
        folder: m.folder, uidvalidity: 1, uid, seen: !!m.seen || m.folder === 'Sent', flagged: !!m.flagged, answered: false, size: raw.length,
      }, { self: ME.address, contacts: m.folder !== 'Bulk' });
      if (id == null) return;
      const key = (db.prepare('SELECT key FROM messages WHERE id = ?').get(id) as { key: string }).key;
      for (const l of m.labels ?? []) db.prepare('INSERT OR IGNORE INTO st.msg_labels (key, label_id) VALUES (?, ?)').run(key, labelIds.get(l)!);
      if (m.archived) db.prepare('INSERT INTO st.msg_state (key, archived_at, updated_at) VALUES (?, ?, ?)').run(key, now, now);
    });
    n++;
  }
  // A second account: the made-up "deals" address that only keeps 30 days.
  for (const [path, name, special] of [['INBOX', 'Inbox', '\\Inbox'], ['Bulk', 'Bulk', '\\Junk']] as const) {
    db.prepare("INSERT OR IGNORE INTO folders (path, account, imap_path, name, special, uidvalidity, seen_on_server) VALUES (?, 'deals', ?, ?, ?, 1, 1)").run(`deals:${path}`, path, name, special);
  }
  const DEALS = { name: 'Jordan Lee', address: 'jordan.deals@example.net' };
  const deals: Demo[] = [
    { folder: 'INBOX', from: trailhead, to: [DEALS], subject: 'Members get early access: winter boots', ago: 3 * H, html: card('Early access 🥾', '<p>Winter boots, 25% off for members until Friday.</p>', '#047857', 'Shop now') },
    { folder: 'INBOX', from: fernleaf, to: [DEALS], subject: 'Your weekly flyer is here', ago: 1 * D + 4 * H, seen: true, html: card('This week at Fernleaf', '<p>Clementines, sourdough and the good olive oil are on sale.</p>', '#65a30d') },
    { folder: 'INBOX', from: northwind, to: [DEALS], subject: 'Fares from $89 this weekend only', ago: 2 * D + 8 * H, html: card('Weekend fares ✈️', '<p>Lisbon, Reykjavík and Montréal from $89 each way.</p>', '#2563eb', 'See fares') },
  ];
  let duid = 0;
  for (const m of deals) {
    const raw = await compose(m, ids, now);
    const parsed = await parseMessage(raw);
    storeMessage(db, raw, parsed, { account: 'deals', folder: `deals:${m.folder}`, uidvalidity: 1, uid: ++duid, seen: !!m.seen, flagged: false, answered: false, size: raw.length }, { self: DEALS.address });
    n++;
  }
  db.prepare("INSERT INTO st.settings (key, value) VALUES ('account:deals', ?) ON CONFLICT (key) DO NOTHING").run(JSON.stringify({ keepDays: 30, notify: false, folders: 'standard' }));
  db.prepare('UPDATE folders SET server_count = (SELECT COUNT(*) FROM messages WHERE folder = folders.path), local_count = (SELECT COUNT(*) FROM messages WHERE folder = folders.path), last_sync = ?').run(now);
  db.prepare("INSERT INTO st.rules (action, field, value, created_at) VALUES ('spam', 'domain', 'promo-blast.example', ?)").run(now);
  db.prepare("INSERT INTO st.rules (action, field, value, label_id, created_at) VALUES ('label', 'from', 'trips@northwind-air.example', ?, ?)").run(labelIds.get('Travel')!, now);
  db.prepare("INSERT INTO st.rules (action, field, value, created_at) VALUES ('notspam', 'from', 'linda.lee@example.com', ?)").run(now);
  db.prepare("UPDATE messages SET rule_spam = 1 WHERE from_addr LIKE '%@promo-blast.example'").run();
  setMeta(db, 'first_download_done', '1');
  setMeta(db, 'demo', '1');
  pairingCode(db);
  return n;
}

export const DEMO_ACCOUNT = ME;
