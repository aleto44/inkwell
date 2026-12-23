import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Loader2, Paperclip, SendHorizontal, Trash2, X } from 'lucide-react';
import { ApiError, api, type AccountInfo, type Address } from '../api.ts';
import { DraftSaver, NOTHING_TYPED, addAddress, chosenAddress, typedAddress, withTyped, type Typed } from '../draft.ts';
import { Avatar, FileIcon } from './bits.tsx';
import { bytes, displayName, uid } from '../util.ts';
import { holdReload } from '../update.ts';

export interface Draft {
  id: string;
  /** Its version, for one that came from the server. */
  updatedAt?: number;
  /** Which account it's sent from (older drafts: the main one). */
  account?: string;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  text: string;
  inReplyTo?: string | null;
  references?: string | null;
  replyToId?: number | null;
  forwardId?: number | null;
  forwardFiles?: { filename: string; size: number; mimeType: string }[];
}

/** How a compose window ended. `gone`: done once the draft is off the server. */
export type Closed = { as: 'sent' | 'discarded'; gone?: Promise<void> } | { as: 'saved'; draft: Draft; withoutFiles: boolean };

interface ComposeProps {
  draft: Draft;
  accounts: AccountInfo[];
  /** It covers the whole screen (phones), so Back closes it. */
  covers: boolean;
  onClose: (how: Closed) => void;
  onError: (msg: string) => void;
}

export function Compose(props: ComposeProps) {
  const [d, setD] = useState<Draft>(props.draft);
  const [typed, setTyped] = useState<Typed>(NOTHING_TYPED);
  const [files, setFiles] = useState<File[]>([]);
  const [showCc, setShowCc] = useState(props.draft.cc.length > 0 || props.draft.bcc.length > 0);
  const [sending, setSending] = useState(false);
  const [saved, setSaved] = useState<'idle' | 'saving' | 'saved'>('idle');
  const fileRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const dirty = useRef(false);
  /** This window: its history entry and its saves are told apart from another window's on the same draft. */
  const [me] = useState(uid);
  const [saver] = useState(() => new DraftSaver(props.draft, me));
  const latest = useRef({ d, typed });
  latest.current = { d, typed };
  const closing = useRef(false);
  const busy = useRef(false);

  // A new version of the app waits until this is closed.
  useEffect(holdReload, []);

  // Save the draft to the server as you type (so it's on every device and survives closing).
  useEffect(() => {
    if (!dirty.current) return;
    setSaved('saving');
    const t = setTimeout(() => {
      // Only about this version: what was typed since isn't saved yet.
      const show = (s: 'saved' | 'idle') => latest.current.d === d && setSaved(s);
      saver
        .save(() => d)
        .then(() => show('saved'))
        .catch(() => show('idle'));
    }, 1200);
    return () => clearTimeout(t);
  }, [d]);

  useEffect(() => {
    // Replies start with the cursor above the quote.
    if (d.to.length && textRef.current) {
      textRef.current.focus();
      textRef.current.setSelectionRange(0, 0);
      textRef.current.scrollTop = 0;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const set = (patch: Partial<Draft>) => {
    dirty.current = true;
    setD((x) => ({ ...x, ...patch }));
  };

  /** Puts addresses that are still being typed on the draft: tapping Send or ✕ doesn't wait for them. */
  const commitTyped = () => {
    const r = withTyped(d, typed);
    if (r.draft !== d) {
      set(r.draft);
      setTyped(r.left);
    }
    return r;
  };

  const close = async () => {
    if (busy.current) return props.onError('Still sending…');
    if (closing.current) return;
    closing.current = true;
    const d = commitTyped().draft;
    const empty = !d.text.trim() && !d.subject.trim() && !d.to.length && !d.cc.length && !d.bcc.length && !files.length;
    if (empty || !dirty.current) {
      if (dirty.current) return drop();
      return props.onClose({ as: 'discarded' });
    }
    setSaved('saving');
    try {
      const now = () => withTyped(latest.current.d, latest.current.typed).draft;
      await saver.save(now);
      if (saver.over) return; // discarded while it was being saved
      props.onClose({ as: 'saved', draft: saver.listed(now()), withoutFiles: files.length > 0 });
    } catch (e) {
      // Closing it now would lose what you wrote.
      closing.current = false;
      setSaved('idle');
      props.onError(`Couldn't save the draft${e instanceof ApiError ? `: ${e.message}` : '. No connection?'}`);
    }
  };

  // The phone's Back button closes it like ✕ does. It adds a history entry of its own, so Back doesn't leave the app
  // or close what's underneath. (Opened from the drafts, it already has that sheet's entry: App.)
  const back = useRef(close);
  back.current = close;
  useEffect(() => {
    if (!props.covers) return;
    const state = () => history.state as { compose?: string } | null;
    const enter = () => history.pushState({ ...state(), compose: me }, '', location.href);
    if (state()?.compose) history.replaceState({ ...state(), compose: me }, '', location.href);
    else enter();
    const pop = () => {
      if (state()?.compose === me) return;
      // Saving takes a moment and can fail: until it's closed, a second Back mustn't leave the app either.
      enter();
      back.current();
    };
    window.addEventListener('popstate', pop);
    return () => {
      window.removeEventListener('popstate', pop);
      // Closed: take our history entry back off.
      if (state()?.compose === me) history.back();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const drop = () => {
    const gone = saver.drop();
    props.onClose({ as: 'discarded', gone });
    gone.catch(() => props.onError("Couldn't delete the draft. No connection?"));
  };
  const discard = () => (busy.current ? props.onError('Still sending…') : drop());

  const send = async () => {
    if (busy.current) return props.onError('Still sending…');
    if (closing.current) return;
    const { draft: d, left } = commitTyped();
    const unclear = (left.to || left.cc || left.bcc).trim();
    if (unclear) return props.onError(`"${unclear}" isn't an email address.`);
    if (!d.to.length && !d.cc.length && !d.bcc.length) return props.onError('Add someone to send it to.');
    busy.current = true;
    setSending(true);
    const form = new FormData();
    for (const f of ['to', 'cc', 'bcc'] as const) form.set(f, JSON.stringify(d[f].map(({ name, addr }) => ({ name, addr }))));
    form.set('subject', d.subject);
    form.set('text', d.text);
    if (d.inReplyTo) form.set('inReplyTo', d.inReplyTo);
    if (d.references) form.set('references', d.references);
    if (d.replyToId) form.set('replyToId', String(d.replyToId));
    if (d.forwardId) form.set('forwardId', String(d.forwardId));
    for (const [k, v] of Object.entries(saver.sending())) form.set(k, v);
    form.set('account', d.account ?? 'main');
    for (const f of files) form.append('file', f, f.name);
    try {
      await api('/api/send', { method: 'POST', body: form, signal: AbortSignal.timeout(5 * 60_000 + Math.round(files.reduce((n, f) => n + f.size, 0) / 20)) }); // and at least 20 KB a second for attachments
      const gone = saver.drop();
      props.onClose({ as: 'sent', gone });
    } catch (e) {
      busy.current = false;
      setSending(false);
      saver.unsure();
      // The server knows a message it has already sent, so asking again is safe.
      props.onError(e instanceof ApiError ? e.message : 'No answer: it may have been sent. Send again to make sure.');
    }
  };

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') send();
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  });

  return (
    <div className="compose" role="dialog" aria-label="New message">
      <div className="compose-top">
        <button className="icon-btn" onClick={close} aria-label="Close">
          <X size={21} />
        </button>
        <div className="t">{d.inReplyTo ? 'Reply' : d.forwardId ? 'Forward' : 'New message'}</div>
        <button className="icon-btn" onClick={discard} title="Discard">
          <Trash2 size={19} />
        </button>
      </div>
      {/* What's typed while it's being sent wouldn't be in it, and would be gone with the window. */}
      <div className="compose-scroll" inert={sending}>
        {props.accounts.length > 1 && (
          <div className="cfield">
            <span>From</span>
            <select className="from-select" value={d.account ?? 'main'} onChange={(e) => set({ account: e.target.value })}>
              {props.accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name ? `${a.name} <${a.address}>` : a.address}
                </option>
              ))}
            </select>
          </div>
        )}
        <Recipients label="To" list={d.to} onChange={(to) => set({ to })} text={typed.to} onText={(to) => setTyped((t) => ({ ...t, to }))} autoFocus={!d.to.length}>
          {!showCc && (
            <button className="icon-btn" style={{ width: 32, height: 32 }} onClick={() => setShowCc(true)} title="Cc and Bcc">
              <ChevronDown size={18} />
            </button>
          )}
        </Recipients>
        {showCc && <Recipients label="Cc" list={d.cc} onChange={(cc) => set({ cc })} text={typed.cc} onText={(cc) => setTyped((t) => ({ ...t, cc }))} />}
        {showCc && <Recipients label="Bcc" list={d.bcc} onChange={(bcc) => set({ bcc })} text={typed.bcc} onText={(bcc) => setTyped((t) => ({ ...t, bcc }))} />}
        <div className="cfield">
          <span>Subject</span>
          <input value={d.subject} onChange={(e) => set({ subject: e.target.value })} placeholder="" />
        </div>
        <textarea ref={textRef} value={d.text} onChange={(e) => set({ text: e.target.value })} placeholder="Say something nice…" />
        {(files.length > 0 || !!d.forwardFiles?.length) && (
          <div className="compose-files">
            {d.forwardFiles?.map((f) => (
              <span className="recip" key={`fw-${f.filename}`} style={{ paddingLeft: 10 }}>
                <FileIcon mime={f.mimeType} size={15} /> {f.filename} <small style={{ color: 'var(--text-3)' }}>{bytes(f.size)}</small>
              </span>
            ))}
            {files.map((f, i) => (
              <span className="recip" key={i} style={{ paddingLeft: 10 }}>
                <FileIcon mime={f.type} size={15} /> {f.name} <small style={{ color: 'var(--text-3)' }}>{bytes(f.size)}</small>
                <button onClick={() => setFiles(files.filter((_, j) => j !== i))} aria-label="Remove">
                  <X size={13} />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="compose-foot">
        <button className="icon-btn" onClick={() => fileRef.current?.click()} title="Attach" disabled={sending}>
          <Paperclip size={20} />
        </button>
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            setFiles([...files, ...Array.from(e.target.files ?? [])]);
            dirty.current = true;
            e.target.value = '';
          }}
        />
        <span className="grow">{saved === 'saving' ? 'Saving…' : saved === 'saved' ? 'Draft saved' : ''}</span>
        <button className="send-btn" onClick={send} disabled={sending}>
          {sending ? <Loader2 size={18} className="spin" /> : <SendHorizontal size={18} />}
          {sending ? 'Sending' : 'Send'}
        </button>
      </div>
    </div>
  );
}

interface RecipientsProps {
  label: string;
  list: Address[];
  onChange: (l: Address[]) => void;
  /** What's typed and not on the list yet. */
  text: string;
  onText: (t: string) => void;
  autoFocus?: boolean;
  children?: React.ReactNode;
}

function Recipients(props: RecipientsProps) {
  const { text: q, onText: setQ } = props;
  const [sugg, setSugg] = useState<Address[]>([]);
  /** The suggestion the arrow keys went to. */
  const [at, setAt] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 1) return setSugg([]);
    let live = true;
    const t = setTimeout(() => {
      api<{ addr: string; name: string }[]>(`/api/contacts?q=${encodeURIComponent(term)}`)
        .then((r) => live && (setSugg(r.filter((a) => !props.list.some((x) => x.addr === a.addr))), setAt(null)))
        .catch(() => {});
    }, 90);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, props.list]);

  const add = (a: Address) => {
    props.onChange(addAddress(props.list, a));
    setQ('');
    setSugg([]);
  };
  const commitTyped = () => {
    const a = typedAddress(q);
    if (a) add(a);
  };
  // What Enter takes is lit up: with a whole address typed, that's the address and none of the suggestions.
  const hl = at ?? (typedAddress(q) ? -1 : 0);
  // Leaving the field adds what was typed, a moment later; the cursor stays where you went.
  const leave = useRef(commitTyped);
  leave.current = commitTyped;

  return (
    <div className="cfield">
      <span>{props.label}</span>
      <div className="recips">
        {props.list.map((a) => (
          <span className="recip" key={a.addr} title={a.addr}>
            <Avatar who={a} />
            {displayName(a)}
            <button onClick={() => props.onChange(props.list.filter((x) => x.addr !== a.addr))} aria-label={`Remove ${a.addr}`}>
              <X size={13} />
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          value={q}
          autoFocus={props.autoFocus}
          type="email"
          inputMode="email"
          autoCapitalize="off"
          onChange={(e) => {
            const v = e.target.value;
            setAt(null);
            if (/[,;\s]$/.test(v) && /@/.test(v)) {
              setQ(v);
              const a = typedAddress(v);
              if (a) return add(a);
            }
            setQ(v);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') (e.preventDefault(), sugg.length && setAt(Math.min(hl + 1, sugg.length - 1)));
            else if (e.key === 'ArrowUp') (e.preventDefault(), sugg.length && setAt(Math.max(hl - 1, 0)));
            else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) return; // that's Send, and it takes what's typed
            else if (e.key === 'Enter' || e.key === 'Tab') {
              const a = chosenAddress(q, sugg, at);
              if (a || q.trim()) e.preventDefault();
              if (a) add(a);
            } else if (e.key === 'Backspace' && !q && props.list.length) props.onChange(props.list.slice(0, -1));
          }}
          onBlur={() => setTimeout(() => (leave.current(), setSugg([])), 150)}
        />
      </div>
      {props.children}
      {sugg.length > 0 && (
        <div className="suggest">
          {sugg.map((a, i) => (
            <button key={a.addr} className={i === hl ? 'hl' : ''} onMouseDown={(e) => (e.preventDefault(), add(a))}>
              <Avatar who={a} size="sm" />
              <div style={{ minWidth: 0 }}>
                {displayName(a)}
                <small>{a.addr}</small>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
