import type { Address, Item } from './api.ts';

const DAY = 86_400_000;

function startOfDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Time for a list row: 3:42 PM today, Tue this week, Mar 4 this year, 3/4/22 before. */
export function shortTime(t: number, now = Date.now()): string {
  const d = new Date(t);
  const today = startOfDay(now);
  if (t >= today) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (t >= today - 6 * DAY) return d.toLocaleDateString([], { weekday: 'short' });
  if (d.getFullYear() === new Date(now).getFullYear()) return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return d.toLocaleDateString([], { month: 'numeric', day: 'numeric', year: '2-digit' });
}

export function longTime(t: number): string {
  const d = new Date(t);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', year: sameYear ? undefined : 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function relative(t: number): string {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/** Group headings for the list: Today, Yesterday, This week, then months, then years. */
export function groupOf(t: number, now = Date.now()): string {
  const today = startOfDay(now);
  if (t >= today) return 'Today';
  if (t >= today - DAY) return 'Yesterday';
  if (t >= today - 6 * DAY) return 'This week';
  const d = new Date(t);
  const n = new Date(now);
  if (d.getFullYear() === n.getFullYear()) return d.toLocaleDateString([], { month: 'long' });
  if (now - t < 365 * DAY) return d.toLocaleDateString([], { month: 'long', year: 'numeric' });
  return String(d.getFullYear());
}

export function displayName(a: Address): string {
  return a.name || a.addr.split('@')[0] || a.addr || '(unknown)';
}

export function initials(a: Address): string {
  const n = displayName(a).replace(/[^\p{L}\p{N}\s]/gu, ' ').trim();
  const parts = n.split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 1).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** A gradient per sender, the same every time. */
export function avatarStyle(a: Address): { background: string } {
  const h = hash(a.addr || a.name);
  const h1 = h % 360;
  const h2 = (h1 + 35 + ((h >> 9) % 50)) % 360;
  return { background: `linear-gradient(135deg, hsl(${h1} 72% 62%), hsl(${h2} 70% 48%))` };
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Splits text marked with \u0002...\u0003 (search matches) into parts. */
export function marked(s: string): { text: string; hit: boolean }[] {
  const out: { text: string; hit: boolean }[] = [];
  const re = /\u0002([\s\S]*?)\u0003/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push({ text: s.slice(last, m.index), hit: false });
    out.push({ text: m[1], hit: true });
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push({ text: s.slice(last), hit: false });
  return out;
}

export function uid(): string {
  return crypto.randomUUID();
}

export function viewTitle(view: string, labels: { id: number; name: string }[], folders: { path: string; name: string }[]): string {
  const fixed: Record<string, string> = { inbox: 'Inbox', starred: 'Starred', sent: 'Sent', archive: 'Archive', spam: 'Spam', deleted: 'Deleted', all: 'All mail' };
  if (fixed[view]) return fixed[view];
  if (view.startsWith('label:')) return labels.find((l) => l.id === Number(view.slice(6)))?.name ?? 'Label';
  if (view.startsWith('folder:')) return folders.find((f) => f.path === view.slice(7))?.name ?? view.slice(7);
  return view;
}

export const isMe = (a: Address, me: string | null) => !!me && a.addr === me;

export function replyAllList(item: { from: Address; to: Address[]; cc: Address[] }, me: string | null): Address[] {
  const seen = new Set<string>();
  const out: Address[] = [];
  for (const a of [item.from, ...item.to, ...item.cc]) {
    if (!a.addr || seen.has(a.addr) || isMe(a, me)) continue;
    seen.add(a.addr);
    out.push(a);
  }
  return out;
}

export function sortItems(items: Item[]): Item[] {
  return [...items].sort((a, b) => b.date - a.date || b.id - a.id);
}
