import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive, ArchiveRestore, ArrowLeft, Code, EyeOff, Forward, Inbox, Loader2, Mail, MailOpen, Reply, ReplyAll, RotateCcw,
  ShieldAlert, ShieldCheck, Star, Tag, Trash2, Ellipsis, Ban, ShieldX, TriangleAlert, Info,
} from 'lucide-react';
import { api, getHtml, getMessage, getSender, openAttachment, post, type Action, type Address, type Full, type Item, type Label, type SenderReport } from '../api.ts';
import { Avatar, FileIcon, LabelPill, Sheet } from './bits.tsx';
import { bytes, displayName, longTime, shortTime } from '../util.ts';

export interface ReaderProps {
  id: number;
  labels: Label[];
  me: string | null;
  wide: boolean;
  onClose: () => void;
  onAct: (ids: number[], action: Action, label?: number) => void;
  onReply: (msg: Full, mode: 'reply' | 'all' | 'forward') => void;
  onRule: (rule: { action: 'spam' | 'notspam'; field: 'from' | 'domain'; value: string }) => void;
  onLabels: () => void;
  onItem: (item: Item) => void;
  leaving: boolean;
}

export function Reader(p: ReaderProps) {
  const [msg, setMsg] = useState<Full | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const [more, setMore] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());

  useEffect(() => {
    let live = true;
    setMsg(null);
    setError(null);
    setExpanded(new Set([p.id]));
    getMessage(p.id)
      .then((m) => {
        if (!live) return;
        setMsg(m);
        // Unread messages of the conversation open too.
        setExpanded(new Set([p.id, ...m.conversation.filter((t) => !t.seen).map((t) => t.id)]));
        if (!m.seen) {
          p.onAct([m.id], 'read');
          setMsg({ ...m, seen: true });
        }
      })
      .catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.id]);

  const act = (a: Action, label?: number) => {
    if (!msg) return;
    p.onAct([msg.id], a, label);
    const patch: Partial<Full> =
      a === 'star' ? { flagged: true } : a === 'unstar' ? { flagged: false } : a === 'unread' ? { seen: false } : a === 'read' ? { seen: true } : {};
    setMsg({ ...msg, ...patch });
  };

  const labelObjs = msg ? msg.labels.map((id) => p.labels.find((l) => l.id === id)).filter((l): l is Label => !!l) : [];
  const thread = msg?.conversation.length ? msg.conversation : msg ? [msg as Item] : [];

  return (
    <div className={`pane reader-pane ${p.leaving ? 'leaving' : ''}`}>
      <div className={`reader-top ${scrolled ? 'scrolled' : ''}`}>
        <button className="icon-btn" onClick={p.onClose} aria-label="Back">
          <ArrowLeft size={21} />
        </button>
        <div className="spacer" />
        {msg && (
          <>
            <button className={`icon-btn ${msg.flagged ? 'on' : ''}`} onClick={() => act(msg.flagged ? 'unstar' : 'star')} title="Star (s)">
              <Star size={20} fill={msg.flagged ? 'currentColor' : 'none'} />
            </button>
            <button className="icon-btn" onClick={p.onLabels} title="Labels (l)">
              <Tag size={20} />
            </button>
            <button className="icon-btn" onClick={() => act('unread')} title="Mark unread (u)">
              <Mail size={20} />
            </button>
            <button className="icon-btn" onClick={() => setMore(true)} title="More">
              <Ellipsis size={20} />
            </button>
          </>
        )}
      </div>
      <div className="reader-scroll" onScroll={(e) => setScrolled((e.target as HTMLElement).scrollTop > 8)}>
        <div className="reader-inner">
          {error && <div className="empty"><h3>Couldn't open it</h3><div>{error}</div></div>}
          {!msg && !error && (
            <div className="more-loader" style={{ paddingTop: 80 }}>
              <Loader2 className="spin" size={24} />
            </div>
          )}
          {msg && (
            <>
              <h1 className="subject">{msg.subject || '(no subject)'}</h1>
              {(labelObjs.length > 0 || msg.spam || msg.deleted || msg.archived) && (
                <div className="subject-labels">
                  {msg.spam && <span className="pill spam">Spam</span>}
                  {msg.deleted && <span className="pill">Deleted</span>}
                  {msg.archived && <span className="pill">Archived</span>}
                  {labelObjs.map((l) => (
                    <LabelPill key={l.id} label={l} />
                  ))}
                </div>
              )}
              {thread.map((t, i) => (
                <MessageCard
                  key={t.id}
                  item={t}
                  full={t.id === msg.id ? msg : null}
                  open={expanded.has(t.id) || i === thread.length - 1}
                  me={p.me}
                  onOpen={() => setExpanded(new Set([...expanded, t.id]))}
                  onReply={p.onReply}
                />
              ))}
            </>
          )}
        </div>
      </div>
      {msg && (
        <div className="actionbar">
          <button className="primary" onClick={() => p.onReply(msg, 'reply')}>
            <Reply size={18} /> Reply
          </button>
          <button className="icon-btn" onClick={() => p.onReply(msg, 'all')} title="Reply all (a)">
            <ReplyAll size={19} />
          </button>
          <button className="icon-btn" onClick={() => p.onReply(msg, 'forward')} title="Forward (f)">
            <Forward size={19} />
          </button>
          <span className="sep" />
          {msg.deleted ? (
            <button className="icon-btn" onClick={() => act('restore')} title="Restore">
              <RotateCcw size={19} />
            </button>
          ) : (
            <>
              {msg.archived ? (
                <button className="icon-btn" onClick={() => act('unarchive')} title="Move to inbox">
                  <ArchiveRestore size={19} />
                </button>
              ) : (
                <button className="icon-btn" onClick={() => act('archive')} title="Archive (e)">
                  <Archive size={19} />
                </button>
              )}
              <button className="icon-btn" onClick={() => act('delete')} title="Delete (#)">
                <Trash2 size={19} />
              </button>
            </>
          )}
          <button className="icon-btn" onClick={() => act(msg.spam ? 'notspam' : 'spam')} title={msg.spam ? 'Not spam' : 'Spam (!)'}>
            {msg.spam ? <Inbox size={19} /> : <ShieldAlert size={19} />}
          </button>
        </div>
      )}
      {more && msg && (
        <Sheet onClose={() => setMore(false)}>
          <h2>{displayName(msg.from)}</h2>
          <p className="sub">{msg.from.addr}</p>
          <div className="menu-list">
            <button className="menu-item" onClick={() => (setMore(false), p.onRule({ action: 'spam', field: 'from', value: msg.from.addr }))}>
              <Ban size={19} />
              <div>
                Always spam from this sender
                <small>Mail from {msg.from.addr} goes straight to Spam, now and later.</small>
              </div>
            </button>
            <button className="menu-item" onClick={() => (setMore(false), p.onRule({ action: 'spam', field: 'domain', value: msg.from.addr.split('@')[1] }))}>
              <ShieldAlert size={19} />
              <div>
                Always spam from @{msg.from.addr.split('@')[1]}
                <small>Everyone at that domain.</small>
              </div>
            </button>
            <button className="menu-item" onClick={() => (setMore(false), p.onRule({ action: 'notspam', field: 'from', value: msg.from.addr }))}>
              <ShieldCheck size={19} />
              <div>
                Never spam from this sender
                <small>Overrides the provider's spam folder and the filter.</small>
              </div>
            </button>
            <button className="menu-item" onClick={() => (setMore(false), act(msg.seen ? 'unread' : 'read'))}>
              {msg.seen ? <Mail size={19} /> : <MailOpen size={19} />}
              {msg.seen ? 'Mark as unread' : 'Mark as read'}
            </button>
            <button
              className="menu-item"
              onClick={async () => {
                setMore(false);
                const src = await api<string>(`/api/messages/${msg.id}/source`);
                const w = window.open('', '_blank');
                if (w) {
                  w.document.title = 'Original message';
                  const pre = w.document.createElement('pre');
                  pre.style.cssText = 'white-space:pre-wrap;font:12px/1.5 ui-monospace,monospace;padding:16px';
                  pre.textContent = src;
                  w.document.body.appendChild(pre);
                }
              }}
            >
              <Code size={19} /> Show original
            </button>
          </div>
        </Sheet>
      )}
    </div>
  );
}

function MessageCard(props: { item: Item; full: Full | null; open: boolean; me: string | null; onOpen: () => void; onReply: ReaderProps['onReply'] }) {
  const [full, setFull] = useState<Full | null>(props.full);
  const [who, setWho] = useState(false);
  useEffect(() => {
    if (props.full) setFull(props.full);
  }, [props.full]);
  useEffect(() => {
    if (props.open && !full) getMessage(props.item.id).then(setFull).catch(() => {});
  }, [props.open, full, props.item.id]);

  const it = props.item;
  const toLine = (full?.to ?? it.to).map((a) => (props.me && a.addr === props.me ? 'me' : displayName(a))).join(', ');
  if (!props.open) {
    return (
      <div className="msg collapsed" onClick={props.onOpen}>
        <div className="msg-head">
          <Avatar who={it.from} size="sm" />
          <div className="msg-who">
            <div className="msg-name">
              <span>{displayName(it.from)}</span>
            </div>
            <div className="msg-preview">{it.snippet}</div>
          </div>
          <div className="msg-time">{shortTime(it.date)}</div>
        </div>
      </div>
    );
  }
  return (
    <div className="msg">
      {/* On the page itself, so it covers the reader's action bar (cards sit beneath it). */}
      {who && createPortal(<SenderSheet id={it.id} me={props.me} onClose={() => setWho(false)} />, document.body)}
      <div className="msg-head">
        <Avatar who={it.from} size="sm" />
        <div className="msg-who tappable" role="button" tabIndex={0} title="Who sent this?" onClick={() => setWho(true)} onKeyDown={(e) => e.key === 'Enter' && setWho(true)}>
          <div className="msg-name">
            <span>{displayName(it.from)}</span>
            <span className="msg-addr">{it.from.addr}</span>
          </div>
          <div className="msg-to">to {toLine || '—'}</div>
        </div>
        <div className="msg-time">
          <span className="long">{longTime(it.date)}</span>
          <span className="short">{shortTime(it.date)}</span>
        </div>
      </div>
      <div className="msg-body">
        {!full ? (
          <div className="more-loader">
            <Loader2 className="spin" size={18} />
          </div>
        ) : (
          <Body msg={full} />
        )}
      </div>
    </div>
  );
}

const NOTE_ICON = { bad: ShieldX, warn: TriangleAlert, good: ShieldCheck, info: Info } as const;

/** Who really sent a message: the checks the provider made, the raw addresses, and what they add up to. */
function SenderSheet({ id, me, onClose }: { id: number; me: string | null; onClose: () => void }) {
  const [r, setR] = useState<SenderReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    getSender(id).then(setR).catch((e) => setError((e as Error).message));
  }, [id]);
  const addrs = (list: Address[]) =>
    list.map((a, i) => (
      <div key={i}>
        {a.name && <Exact s={a.name} />} <span className="mono">{a.addr}</span>
        {me && a.addr === me && <span className="pill acct">you</span>}
      </div>
    ));
  const check = (label: string, c: { result: string; domain: string | null } | null | undefined, verb: string, after?: string) => (
    <div className="chk">
      <span className={`chk-res ${c?.result === 'pass' ? 'pass' : c?.result === 'fail' || c?.result === 'softfail' ? 'fail' : ''}`}>{c?.result ?? 'none'}</span>
      <b>{label}</b>
      {c?.domain && (
        <>
          <small>{verb}</small> <span className="mono">{c.domain}</span>
        </>
      )}
      {after && <small>{after}</small>}
    </div>
  );
  return (
    <Sheet onClose={onClose}>
      <div className="sender-sheet">
        {error && <p className="sub">{error}</p>}
        {!r && !error && (
          <div className="more-loader">
            <Loader2 className="spin" size={20} />
          </div>
        )}
        {r && (
          <>
            <h2>
              <Exact s={r.from.name || r.from.addr} />
            </h2>
            <p className="sub mono">{r.from.addr}</p>
            <div className="notes">
              {r.notes.map((n, i) => {
                const Icon = NOTE_ICON[n.level];
                return (
                  <div key={i} className={`note ${n.level}`}>
                    <Icon size={17} />
                    <span>{n.text}</span>
                  </div>
                );
              })}
            </div>
            <div className="kv">
              <span>From</span>
              <div>{addrs([r.from])}</div>
              {r.nameAddr && (
                <>
                  <span>Name claims</span>
                  <div className="mono bad">{r.nameAddr}</div>
                </>
              )}
              {r.replyTo && (
                <>
                  <span>Replies go to</span>
                  <div className="mono">{r.replyTo}</div>
                </>
              )}
              {r.sender && (
                <>
                  <span>Sent on behalf by</span>
                  <div className="mono">{r.sender}</div>
                </>
              )}
              {r.returnPath && (
                <>
                  <span>Bounces go to</span>
                  <div className="mono">{r.returnPath}</div>
                </>
              )}
              <span>To</span>
              <div>{r.to.length ? addrs(r.to) : '—'}</div>
              {r.cc.length > 0 && (
                <>
                  <span>Cc</span>
                  <div>{addrs(r.cc)}</div>
                </>
              )}
              {r.deliveredTo && (
                <>
                  <span>Delivered to</span>
                  <div className="mono">{r.deliveredTo}</div>
                </>
              )}
              {r.server && (
                <>
                  <span>Sending server</span>
                  <div className="mono">
                    {r.server.host ?? ''} {r.server.ip && <span className="dim">{r.server.ip}</span>}
                  </div>
                </>
              )}
              {r.messageId && (
                <>
                  <span>Message ID</span>
                  <div className="mono dim">{r.messageId}</div>
                </>
              )}
            </div>
            <h3 className="sheet-h">Checks by {r.auth?.by || 'your provider'}</h3>
            {r.auth ? (
              <div className="checks">
                {check('DMARC', r.auth.dmarc, 'the From address is', r.auth.dmarc?.policy ? `(policy: ${r.auth.dmarc.policy})` : undefined)}
                {r.auth.dkim.length ? r.auth.dkim.map((k, i) => <div key={i}>{check('DKIM', k, 'signed by')}</div>) : check('DKIM', null, '')}
                {check('SPF', r.auth.spf, 'server allowed by')}
              </div>
            ) : (
              <p className="sub">None recorded.</p>
            )}
            <p className="sub fine">
              {r.history.fromAddr} message{r.history.fromAddr === 1 ? '' : 's'} from this address, {r.history.fromDomain} from @{r.domain}
              {r.filter != null && <> · learning filter {Math.round(r.filter * 100)}% spam</>}
            </p>
          </>
        )}
      </div>
    </Sheet>
  );
}

/**
 * A name exactly as written, with anything outside plain English letters marked, so look-alikes
 * (Cyrillic а for a, Greek ο for o) and hidden characters show.
 */
function Exact({ s }: { s: string }) {
  const parts: { odd: boolean; t: string }[] = [];
  for (const ch of s) {
    const odd = /[\p{L}\p{M}\p{Cf}]/u.test(ch) && !/[A-Za-z\u00C0-\u017F]/.test(ch);
    const shown = /\p{Cf}/u.test(ch) ? '·' : ch;
    if (parts.length && parts[parts.length - 1].odd === odd) parts[parts.length - 1].t += shown;
    else parts.push({ odd, t: shown });
  }
  return (
    <>
      {parts.map((p, i) =>
        p.odd ? (
          <mark key={i} className="odd" title="Not a plain English letter">
            {p.t}
          </mark>
        ) : (
          <span key={i}>{p.t}</span>
        ),
      )}
    </>
  );
}

function Body({ msg }: { msg: Full }) {
  const [images, setImages] = useState(msg.imagesAllowed);
  const [html, setHtml] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(200);

  useEffect(() => {
    if (!msg.hasHtml) return;
    let live = true;
    getHtml(msg.id, images).then((h) => live && setHtml(h));
    return () => {
      live = false;
    };
  }, [msg.id, msg.hasHtml, images]);

  const fit = () => {
    const doc = frame.current?.contentDocument;
    if (!doc) return;
    // Not documentElement.scrollHeight: that's never less than the frame's own height, so a short message
    // (one with its pictures blocked, say) would keep the frame's starting height and leave a blank space.
    const measure = () => setHeight(Math.max(doc.documentElement.offsetHeight, doc.body?.scrollHeight ?? 0) + 2);
    measure();
    const ro = new ResizeObserver(measure);
    if (doc.body) ro.observe(doc.body);
    doc.querySelectorAll('img').forEach((img) => img.addEventListener('load', measure));
  };

  return (
    <>
      {msg.hasHtml && msg.remoteImages > 0 && !images && (
        <div className="privacy">
          <EyeOff size={17} />
          <span className="grow">Images are hidden, so the sender can't tell you opened this.</span>
          <button className="link-btn" onClick={() => setImages(true)}>
            Show
          </button>
          <button
            className="link-btn"
            onClick={() => {
              setImages(true);
              post('/api/images/allow', { addr: msg.from.addr });
            }}
          >
            Always
          </button>
        </div>
      )}
      {msg.hasHtml ? (
        <div className="paper">
          {html == null ? (
            <div className="more-loader" style={{ background: '#fff', color: '#999' }}>
              <Loader2 className="spin" size={18} />
            </div>
          ) : (
            <iframe
              ref={frame}
              title="Message"
              sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
              srcDoc={html}
              style={{ height }}
              onLoad={fit}
            />
          )}
        </div>
      ) : (
        <PlainText text={msg.text} />
      )}
      {msg.files.length > 0 && (
        <div className="files">
          {msg.files.map((f) => (
            <button key={f.index} className="file" onClick={() => openAttachment(msg.id, f.index, f.filename, f.mimeType).catch((e) => alert(e.message))}>
              <span className="file-icon">
                <FileIcon mime={f.mimeType} />
              </span>
              <span style={{ minWidth: 0 }}>
                <div className="file-name">{f.filename}</div>
                <div className="file-size">{bytes(f.size)}</div>
              </span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

/** Plain text with links, and quoted replies dimmed. */
function PlainText({ text }: { text: string }) {
  const blocks: { quote: boolean; lines: string[] }[] = [];
  for (const line of text.replace(/\r/g, '').split('\n')) {
    const q = /^\s*>/.test(line);
    if (!blocks.length || blocks[blocks.length - 1].quote !== q) blocks.push({ quote: q, lines: [] });
    blocks[blocks.length - 1].lines.push(q ? line.replace(/^\s*>\s?/, '') : line);
  }
  const linkify = (s: string, k: number) =>
    s.split(/(https?:\/\/[^\s<>"')\]]+)/g).map((part, i) =>
      /^https?:\/\//.test(part) ? (
        <a key={`${k}-${i}`} href={part} target="_blank" rel="noopener noreferrer">
          {part}
        </a>
      ) : (
        part
      ),
    );
  return (
    <div className="plain">
      {blocks.map((b, i) =>
        b.quote ? (
          <span className="quote" key={i}>
            {linkify(b.lines.join('\n'), i)}
          </span>
        ) : (
          <span key={i}>{linkify(b.lines.join('\n').replace(/^\n+|\n+$/g, i === 0 ? '' : '\n'), i)}</span>
        ),
      )}
    </div>
  );
}
