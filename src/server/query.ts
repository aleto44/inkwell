// Search queries, Gmail-style: free words plus operators.
//
//   words "exact phrase"           anywhere (subject, people, body, attachment names)
//   from:amazon  to:bob  subject:invoice
//   in:inbox|sent|archive|spam|deleted|starred|all|anywhere   in:"Folder name"
//   is:unread|read|starred  has:attachment
//   after:2019  after:2019-06  before:2020-01-15  year:2019  older:30d  newer:2w
//   label:receipts
//   -word  -from:x                 leave out

export interface Query {
  /** An FTS5 MATCH expression, or '' when there are no words. */
  match: string;
  where: string[];
  params: (string | number)[];
  view: string | null;
  label: string | null;
  /** True when the query has any words (results can be highlighted). */
  hasText: boolean;
}

const tok = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const phrase = (words: string[], prefix: boolean) => `"${words.join(' ')}"${prefix ? '*' : ''}`;

function parseDate(s: string, end: boolean): number | null {
  const m = s.match(/^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?$/);
  if (m) {
    const y = Number(m[1]);
    const mo = m[2] ? Number(m[2]) - 1 : end ? 11 : 0;
    if (!end) return Date.UTC(y, mo, m[3] ? Number(m[3]) : 1);
    if (m[3]) return Date.UTC(y, mo, Number(m[3]) + 1);
    return Date.UTC(y, mo + 1, 1);
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function parseAge(s: string): number | null {
  const m = s.match(/^(\d+)([dwmy])$/);
  if (!m) return null;
  const days = { d: 1, w: 7, m: 30, y: 365 }[m[2] as 'd' | 'w' | 'm' | 'y'] * Number(m[1]);
  return Date.now() - days * 86_400_000;
}

/** Splits on spaces, keeping "quoted phrases" and op:"quoted values" together. */
export function splitTerms(q: string): string[] {
  return q.match(/-?[a-z]+:"[^"]*"?|-?"[^"]*"?|\S+/gi) ?? [];
}

export function parseQuery(q: string): Query {
  const out: Query = { match: '', where: [], params: [], view: null, label: null, hasText: false };
  const pos: string[] = [];
  const neg: string[] = [];
  const terms = splitTerms(q);
  const endsOpen = !/\s$/.test(q);
  terms.forEach((raw, i) => {
    const last = i === terms.length - 1 && endsOpen;
    let t = raw;
    const not = t.startsWith('-') && t.length > 1;
    if (not) t = t.slice(1);
    const op = t.match(/^([a-z]+):(.*)$/i);
    const fts = not ? neg : pos;
    if (op) {
      const name = op[1].toLowerCase();
      const value = op[2].replace(/^"|"$/g, '');
      const words = tok(value);
      switch (name) {
        case 'from':
          if (words.length) fts.push(`sender : ${phrase(words, last)}`);
          return;
        case 'to':
        case 'cc':
          if (words.length) fts.push(`recipients : ${phrase(words, last)}`);
          return;
        case 'subject':
          if (words.length) fts.push(`subject : ${phrase(words, last)}`);
          return;
        case 'filename':
          if (words.length) fts.push(`files : ${phrase(words, last)}`);
          return;
        case 'in':
          out.view = value.toLowerCase() === 'anywhere' ? 'anywhere' : ['inbox', 'sent', 'archive', 'spam', 'deleted', 'starred', 'all'].includes(value.toLowerCase()) ? value.toLowerCase() : `folder:${value}`;
          return;
        case 'label':
          out.label = value;
          return;
        case 'is': {
          const v = value.toLowerCase();
          const cond = v === 'unread' ? 'm.seen = 0' : v === 'read' ? 'm.seen = 1' : v === 'starred' ? 'm.flagged = 1' : null;
          if (cond) out.where.push(not ? `NOT (${cond})` : cond);
          return;
        }
        case 'has':
          if (/^attach/i.test(value)) out.where.push(not ? 'm.attachments = 0' : 'm.attachments > 0');
          return;
        case 'after':
        case 'since': {
          const d = parseDate(value, false);
          if (d != null) out.where.push('m.date >= ?'), out.params.push(d);
          return;
        }
        case 'before': {
          const d = parseDate(value, false);
          if (d != null) out.where.push('m.date < ?'), out.params.push(d);
          return;
        }
        case 'year':
        case 'during': {
          const a = parseDate(value, false);
          const b = parseDate(value, true);
          if (a != null && b != null) out.where.push('m.date >= ? AND m.date < ?'), out.params.push(a, b);
          return;
        }
        case 'older': {
          const d = parseAge(value);
          if (d != null) out.where.push('m.date < ?'), out.params.push(d);
          return;
        }
        case 'newer': {
          const d = parseAge(value);
          if (d != null) out.where.push('m.date >= ?'), out.params.push(d);
          return;
        }
      }
      // Not an operator we know (a time like 10:30, a URL): search for it as words.
    }
    const words = tok(t);
    if (!words.length) return;
    if (t.startsWith('"')) fts.push(phrase(words, false));
    else if (words.length > 1) fts.push(phrase(words, last));
    else fts.push(`"${words[0]}"${last ? '*' : ''}`);
  });
  if (pos.length) {
    out.match = pos.join(' AND ');
    out.hasText = true;
    if (neg.length) out.match += neg.map((n) => ` NOT ${n}`).join('');
  } else if (neg.length) {
    out.where.push(`m.id NOT IN (SELECT rowid FROM search WHERE search MATCH ?)`);
    out.params.push(neg.join(' OR '));
  }
  return out;
}
