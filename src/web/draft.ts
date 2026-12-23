// What becomes of a message while it's being written: the addresses typed so far, and saving it as a draft.
// How it looks is ui/Compose.tsx.

import { ApiError, api, type Address } from './api.ts';
import type { Draft } from './ui/Compose.tsx';
import { uid } from './util.ts';

export type Field = 'to' | 'cc' | 'bcc';
/** What's typed in each address field and isn't an address on the list yet. */
export type Typed = Record<Field, string>;
export const NOTHING_TYPED: Typed = { to: '', cc: '', bcc: '' };

/** The address that was typed, if it's a whole one. */
export function typedAddress(text: string): Address | null {
  const t = text.trim().replace(/[,;]$/, '').replace(/^<(.*)>$/, '$1');
  return /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(t) ? { name: '', addr: t.toLowerCase() } : null;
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

/**
 * What Enter or Tab takes in an address field: the suggestion the arrow keys went to, else the address if it's typed in
 * full (with the name it's known by), else the first suggestion. `at` is null until an arrow key is used.
 */
export function chosenAddress(text: string, suggestions: Address[], at: number | null): Address | null {
  const typed = typedAddress(text);
  if (at === null && typed) return suggestions.find((s) => s.addr.toLowerCase() === typed.addr) ?? typed;
  return suggestions[at ?? 0] ?? typed;
}

/** Keeps the server's copy of one draft, for one compose window. */
export class DraftSaver {
  /** Which draft it is on the server. A new one when somebody else has changed the old one meanwhile: both are kept. */
  id: string;
  private window: string;
  /** The version on the server this window started from or saved last; 0: none yet. */
  private base: number;
  /** Whether there may be anything on the server. */
  private there: boolean;
  private kept = '';
  /** Dropped: sent or discarded. */
  over = false;
  private last: Promise<void> = Promise.resolve();

  constructor(draft: Pick<Draft, 'id' | 'updatedAt'>, window: string) {
    this.id = draft.id;
    this.base = draft.updatedAt ?? 0;
    this.there = !!draft.updatedAt;
    this.window = window;
  }

  /** Done once the server has the draft as `now` gives it, also if that changes meanwhile. Fails if it can't be saved. */
  save(now: () => Draft): Promise<void> {
    // One at a time: an older version must not arrive after a newer one.
    return this.next(async () => {
      for (let d = now(); !this.over && JSON.stringify(d) !== this.kept; d = now()) {
        const body = JSON.stringify({ ...d, id: this.id, window: this.window });
        this.there = true;
        try {
          const r = await api<{ updatedAt: number }>(`/api/drafts/${this.id}?base=${this.base}`, { method: 'PUT', body, signal: AbortSignal.timeout(10_000) });
          this.base = r.updatedAt;
          this.kept = JSON.stringify(d);
        } catch (e) {
          if (!(e instanceof ApiError && e.status === 409)) throw e;
          this.id = uid();
          this.base = 0;
        }
      }
    });
  }

  /** The draft as it's listed, once saved. */
  listed(d: Draft): Draft {
    return { ...d, id: this.id, updatedAt: this.base };
  }

  /** The fields that let the server take this draft away once the message is sent. */
  sending(): Record<string, string> {
    return { draftId: this.id, draftBase: String(this.base), window: this.window };
  }

  /** The message may have been sent, and the draft be gone with it: the next save really saves. */
  unsure(): void {
    this.next(async () => void (this.kept = ''));
  }

  /** Sent or discarded: saves nothing more, waits for a save that's under way, and takes the draft off the server. */
  drop(): Promise<void> {
    this.over = true;
    return this.next(async () => {
      if (this.there) await api(`/api/drafts/${this.id}?base=${this.base}&window=${this.window}`, { method: 'DELETE', signal: AbortSignal.timeout(10_000) });
    });
  }

  private next(step: () => Promise<void>): Promise<void> {
    return (this.last = this.last.catch(() => {}).then(step));
  }
}
