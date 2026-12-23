// What becomes of a message while it's being written: the addresses typed so far. How it looks is ui/Compose.tsx.

import type { Address } from './api.ts';
import type { Draft } from './ui/Compose.tsx';

export type Field = 'to' | 'cc' | 'bcc';
/** What's typed in each address field and isn't an address on the list yet. */
export type Typed = Record<Field, string>;
export const NOTHING_TYPED: Typed = { to: '', cc: '', bcc: '' };

/** The address that was typed, if it's a whole one. */
export function typedAddress(text: string): Address | null {
  const t = text.trim().replace(/[,;]$/, '');
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t) ? { name: '', addr: t.toLowerCase() } : null;
}

/** Nobody is on a list twice. */
export const addAddress = (list: Address[], a: Address): Address[] => (list.some((x) => x.addr.toLowerCase() === a.addr.toLowerCase()) ? list : [...list, a]);

/** The draft with the addresses still being typed on it, and what's left typed because it isn't an address (yet). */
export function withTyped(d: Draft, typed: Typed): { draft: Draft; left: Typed } {
  let draft = d;
  const left = { ...typed };
  for (const f of ['to', 'cc', 'bcc'] as const) {
    const a = typedAddress(typed[f]);
    if (a) draft = { ...draft, [f]: addAddress(draft[f], a) };
    if (a || !typed[f].replace(/[\s,;]/g, '')) left[f] = '';
  }
  return { draft, left };
}
