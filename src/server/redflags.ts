// Red flags: tell-tale shapes of bulk scam mail that don't depend on the filter having learned
// anything. Scammers send from domains they own (so SPF, DKIM and DMARC pass) and pad messages with
// harmless words to fool word-counting filters, but they also randomise names and subjects so no two
// copies match, and that randomness has a shape:
//
//   CL0UD5torage5upportJ1IOXWKS4T8 <hornleinmayliaknaal+5nlg@calema.racketivo.bond>
//   We've blocked your accountQCQYKCV2VI40QRQ
//   ALDI ALDI ALDI ALDI ALDI ALDI ALDI ALDI ...
//
// Each flag has a weight; RED_FLAG_SPAM or more means spam. The weights were set against a real
// mailbox of ~11,000 messages so that no inbox mail you'd want reaches the line on its own.

import type { Parsed } from './ingest.ts';

export interface RedFlag {
  id: string;
  /** What's wrong, for people. */
  label: string;
  weight: number;
}

export const RED_FLAG_SPAM = 4;

/** Change this when the checks change, so mail already checked is checked again. */
export const RED_FLAGS_VERSION = '1';

/** Top-level domains that are nearly all throwaway sending domains in practice. */
const CHEAP_TLDS = new Set([
  'bond', 'cfd', 'sbs', 'click', 'top', 'xyz', 'icu', 'buzz', 'rest', 'monster', 'quest', 'cyou', 'lol',
  'mom', 'boats', 'autos', 'hair', 'beauty', 'skin', 'makeup', 'fun', 'cam', 'gq', 'ml', 'cf', 'tk', 'ga',
  'pw', 'zip', 'mov', 'my.id', 'biz.id', 'web.id',
]);

/** Digits standing in for letters, inside a word: CL0UD, 5upport, B1ll1ng. */
function leet(s: string): boolean {
  for (const w of s.split(/[^\p{L}\p{N}]+/u)) {
    if ((w.match(/\p{L}/gu) ?? []).length < 4) continue;
    if (/\p{L}[0135]\p{L}/u.test(w) || /^[05]\p{L}{4}/u.test(w)) return true;
  }
  return false;
}

/** Latin words with Greek or Cyrillic look-alikes mixed in (Deροsit, Aleɾt), or invisible characters inside a word (Ac\u200Ccount). */
function lookalikes(s: string): boolean {
  const t = s.normalize('NFC');
  for (const w of t.split(/[^\p{L}]+/u)) {
    if (w.length < 3) continue;
    const latin = /\p{Script=Latin}/u.test(w);
    if (latin && /[\p{Script=Greek}\p{Script=Cyrillic}]/u.test(w)) return true;
    if (latin && /[\u0250-\u02AF\u1D00-\u1D7F]/u.test(w)) return true; // IPA and small capitals: ɾ, ᴀ
  }
  // Inside a word only: newsletters put them at the start or end of subjects to shape the preview.
  return /\p{L}[\u00AD\u200B-\u200D\u2060-\u206F\uFEFF]+\p{L}/u.test(t);
}

function randomRun(run: string, glued: boolean): boolean {
  const letters = run.replace(/[0-9]/g, '');
  const digits = run.length - letters.length;
  if (letters.length < 5) return false; // order and booking numbers: C498126152, RX11542850
  const vowels = (letters.match(/[AEIOU]/g) ?? []).length / letters.length;
  // Glued onto a word (accountQCQYKCV2VI40QRQ) is telling already; standing alone it must also mix
  // in digits, so a word in capitals (STRENGTH) never counts.
  return glued ? vowels < 0.4 : digits > 0 && vowels < 0.3;
}

/** A run of random capitals and digits at the end: accountQCQYKCV2VI40QRQ, Reminder VSHJF4CQJN. */
function randomTail(s: string): boolean {
  const m = s.trim().match(/(^|.)([A-Z0-9]{8,})$/u);
  if (!m) return false;
  return randomRun(m[2], /[\p{Ll}#.\-_]/u.test(m[1]));
}

/** The same word over and over: padding to drown the message's real words. */
function padding(text: string): boolean {
  const words = text.slice(0, 5000).split(/\s+/);
  let run = 1;
  for (let i = 1; i < words.length; i++) {
    if (words[i] === words[i - 1] && /^\p{L}{3,}$/u.test(words[i])) {
      if (++run >= 15) return true;
    } else run = 1;
  }
  return false;
}

function tld(domain: string): string {
  const parts = domain.split('.');
  const two = parts.slice(-2).join('.');
  return CHEAP_TLDS.has(two) ? two : (parts.at(-1) ?? '');
}

export function redFlags(p: Pick<Parsed, 'subject' | 'text' | 'from'>): RedFlag[] {
  const out: RedFlag[] = [];
  const name = p.from.name ?? '';
  const domain = (p.from.addr ?? '').split('@')[1] ?? '';
  if (leet(name)) out.push({ id: 'name-leet', label: 'The sender name swaps letters for digits (like 0 for O)', weight: 3 });
  if (lookalikes(name) || lookalikes(p.subject))
    out.push({ id: 'lookalikes', label: 'Look-alike letters from other alphabets, or hidden characters, in the name or subject', weight: 4 });
  if (randomTail(name)) out.push({ id: 'name-random', label: 'The sender name ends in random letters and digits', weight: 2 });
  if (randomTail(p.subject)) out.push({ id: 'subject-random', label: 'The subject ends in random letters and digits', weight: 2 });
  if (padding(p.text)) out.push({ id: 'padding', label: 'The text repeats one word over and over, to fool spam filters', weight: 2 });
  const t = tld(domain);
  if (CHEAP_TLDS.has(t)) out.push({ id: 'cheap-domain', label: `Sent from a .${t} address, a kind mostly used for throwaway mail`, weight: 1 });
  return out;
}

export function redFlagScore(flags: RedFlag[]): number {
  return flags.reduce((s, f) => s + f.weight, 0);
}
