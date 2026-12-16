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
export const RED_FLAGS_VERSION = '3';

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

/** The registrable part of a domain, roughly: mail.paypal.com -> paypal.com, x.co.uk -> x.co.uk. */
export function baseDomain(domain: string): string {
  const parts = domain.toLowerCase().split('.');
  const two = parts.slice(-2).join('.');
  return parts.length > 2 && /^(co|com|org|net|ac|gov|edu|my|biz|web)\.[a-z]{2}$/.test(two) ? parts.slice(-3).join('.') : two;
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const SKIP = new Set(['head', 'style', 'script', 'title']);
const HIDES = /(?:^|[;\s"'])(?:display\s*:\s*none|visibility\s*:\s*hidden)/i;

/**
 * How much readable text an HTML message shows, and how much it hides (inside display:none or
 * visibility:hidden). Counts letters and digits only, so the invisible filler of a preview line
 * (&#847; &zwnj; &shy;) counts for nothing. Also the sites hidden links go to, and how many hidden
 * links go nowhere (href="#" or empty).
 */
export function textShown(html: string): { shown: number; hidden: number; hiddenSites: Set<string>; hiddenDead: number } {
  let shown = 0;
  let hidden = 0;
  let hiddenDead = 0;
  const hiddenSites = new Set<string>();
  const stack: { tag: string; hides: boolean; skip: boolean }[] = [];
  let hiding = 0;
  let skipping = 0;
  const count = (t: string) => {
    if (skipping) return;
    const n = (t.replace(/&[a-z]+;|&#x?[0-9a-f]+;/gi, ' ').match(/[\p{L}\p{N}]/gu) ?? []).length;
    if (hiding) hidden += n;
    else shown += n;
  };
  const tags = /<!--[\s\S]*?-->|<[!?][^>]*>|<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let at = 0;
  for (let m; (m = tags.exec(html)); ) {
    count(html.slice(at, m.index));
    at = tags.lastIndex;
    if (!m[2]) continue; // a comment, <!DOCTYPE>, <?xml?>
    const tag = m[2].toLowerCase();
    if (m[1]) {
      const i = stack.findLastIndex((e) => e.tag === tag);
      if (i < 0) continue; // a stray closing tag
      for (const e of stack.splice(i)) {
        if (e.hides) hiding--;
        if (e.skip) skipping--;
      }
    } else if (!VOID.has(tag) && !m[3].endsWith('/')) {
      const style = /\bstyle\s*=\s*("[^"]*"|'[^']*')/i.exec(m[3])?.[1] ?? '';
      const e = { tag, hides: HIDES.test(style), skip: SKIP.has(tag) };
      if (e.hides) hiding++;
      if (e.skip) skipping++;
      stack.push(e);
      if (hiding && tag === 'a') {
        const site = /\bhref\s*=\s*["']?\s*https?:\/\/([^/?#"'\s>:]+)/i.exec(m[3])?.[1];
        if (site) hiddenSites.add(site.toLowerCase());
        else if (/\bhref\s*=\s*(["'])\s*#?\s*\1/i.test(m[3])) hiddenDead++;
      }
    }
  }
  count(html.slice(at));
  return { shown, hidden, hiddenSites, hiddenDead };
}

/**
 * A whole hidden message under a few visible words: what you see is a picture and a line or two,
 * and the filter reads someone else's harmless newsletter that you never see, copied with its links
 * to that other company. Newsletters hide text too (a plain-text version of their pictures, a note
 * for plain-text readers), but those links go to the sender's own site, and they show a real footer.
 * Some copies strip the decoy's links to "#" and keep it short (mostly pictures), so a hidden block
 * with nothing shown at all, or with several dead links, is enough. On an 11,000-message mailbox
 * neither matched anything but scams.
 */
function hiddenDecoy(html: string | null | undefined, senderDomain: string): boolean {
  if (!html) return false;
  const { shown, hidden, hiddenSites, hiddenDead } = textShown(html);
  if (hidden >= 300 && shown < 50) return true;
  if (hidden >= 200 && hiddenDead >= 3) return true;
  if (hidden < 300 || hidden < 4 * shown || shown >= 300) return false;
  const mine = baseDomain(senderDomain);
  return [...hiddenSites].some((s) => baseDomain(s) !== mine);
}

function tld(domain: string): string {
  const parts = domain.split('.');
  const two = parts.slice(-2).join('.');
  return CHEAP_TLDS.has(two) ? two : (parts.at(-1) ?? '');
}

export function redFlags(p: Pick<Parsed, 'subject' | 'text' | 'from'> & { html?: string | null }): RedFlag[] {
  const out: RedFlag[] = [];
  const name = p.from.name ?? '';
  const domain = (p.from.addr ?? '').split('@')[1] ?? '';
  if (leet(name)) out.push({ id: 'name-leet', label: 'The sender name swaps letters for digits (like 0 for O)', weight: 3 });
  if (lookalikes(name) || lookalikes(p.subject))
    out.push({ id: 'lookalikes', label: 'Look-alike letters from other alphabets, or hidden characters, in the name or subject', weight: 4 });
  if (randomTail(name)) out.push({ id: 'name-random', label: 'The sender name ends in random letters and digits', weight: 2 });
  if (randomTail(p.subject)) out.push({ id: 'subject-random', label: 'The subject ends in random letters and digits', weight: 2 });
  if (padding(p.text)) out.push({ id: 'padding', label: 'The text repeats one word over and over, to fool spam filters', weight: 2 });
  if (hiddenDecoy(p.html, domain))
    out.push({ id: 'hidden-decoy', label: 'Most of the message is hidden text you never see, there only to fool spam filters', weight: 4 });
  const t = tld(domain);
  if (CHEAP_TLDS.has(t)) out.push({ id: 'cheap-domain', label: `Sent from a .${t} address, a kind mostly used for throwaway mail`, weight: 1 });
  return out;
}

export function redFlagScore(flags: RedFlag[]): number {
  return flags.reduce((s, f) => s + f.weight, 0);
}
