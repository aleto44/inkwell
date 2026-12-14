// A message's HTML, made safe to show: it goes into a sandboxed iframe (no scripts, no forms) with
// a Content-Security-Policy that blocks everything from outside unless you allow images. Remote
// images are blocked by default because they tell the sender when (and where) you opened it.
// Images attached to the message itself (cid:) are inlined as data: URLs.

import type { Parsed } from './ingest.ts';

export interface RenderOptions {
  images: boolean;
  /** The colour scheme the app is in; mail keeps its own look on a light "paper" either way. */
  dark?: boolean;
}

const KILL_TAGS = /<(script|iframe|frame|frameset|object|embed|applet|form|base|meta|link)\b[\s\S]*?(?:<\/\1\s*>|\/?>)/gi;

export function sanitize(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(KILL_TAGS, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|action|formaction|xlink:href)\s*=\s*(["']?)\s*javascript:[^"'>\s]*\2/gi, '$1=$2#$2');
}

/** Counts the remote images a message would load. */
export function remoteImages(html: string): number {
  const imgs = html.match(/<img\b[^>]*\bsrc\s*=\s*["']?\s*https?:/gi)?.length ?? 0;
  const bg = html.match(/url\(\s*["']?https?:/gi)?.length ?? 0;
  return imgs + bg;
}

export function renderHtml(p: Parsed, opts: RenderOptions): string {
  let html = p.html ?? '';
  // cid: images, from the message itself.
  const raw = p as Parsed & { _cid?: Map<string, string> };
  if (raw._cid) {
    html = html.replace(/cid:([^"'\s)>]+)/gi, (m, id: string) => raw._cid!.get(id.toLowerCase()) ?? m);
  }
  html = sanitize(html);
  const img = opts.images ? 'data: cid: https: http:' : 'data: cid:';
  const csp = `default-src 'none'; img-src ${img}; style-src 'unsafe-inline'${opts.images ? ' https:' : ''}; font-src data:${opts.images ? ' https:' : ''}; media-src 'none'; frame-src 'none'; form-action 'none'`;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<base target="_blank">
<style>
  html, body { margin: 0; padding: 0; background: #fff; color: #1d1d22; }
  body { padding: 18px 18px 22px; font: 15px/1.55 -apple-system, system-ui, "Segoe UI", Roboto, Inter, sans-serif;
         overflow-wrap: anywhere; word-break: normal; -webkit-text-size-adjust: 100%; }
  img { max-width: 100%; height: auto; }
  /* A blocked image shows its alt text instead, which mail often puts in a line-height:0 cell, cutting it in half. */
  img { line-height: normal; }
  table { max-width: 100% !important; }
  a { color: #4f46e5; }
  blockquote { margin: 0 0 0 .6em; padding-left: .8em; border-left: 3px solid #d9d9e3; color: #555; }
  pre { white-space: pre-wrap; }
</style></head><body>${html}</body></html>`;
}

/** Attaches the message's inline images (cid:) as data: URLs, for renderHtml. */
export async function withInlineImages(p: Parsed, raw: Uint8Array): Promise<Parsed> {
  if (!p.html || !/cid:/i.test(p.html)) return p;
  const { default: PostalMime } = await import('postal-mime');
  const email = await PostalMime.parse(raw, { attachmentEncoding: 'base64' });
  const map = new Map<string, string>();
  for (const a of email.attachments) {
    if (a.contentId && a.mimeType.startsWith('image/')) {
      map.set(a.contentId.replace(/^<|>$/g, '').toLowerCase(), `data:${a.mimeType};base64,${a.content as string}`);
    }
  }
  return Object.assign(Object.create(Object.getPrototypeOf(p)), p, { _cid: map });
}
