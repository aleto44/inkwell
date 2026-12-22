import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Archive, ArchiveRestore, Inbox, Loader2, Menu, Paperclip, RefreshCw, RotateCcw, Search, ShieldAlert, SquarePen, Star, Trash2, X, Zap } from 'lucide-react';
import type { Action, Item, Label } from '../api.ts';
import { Avatar, LabelPill, Marked } from './bits.tsx';
import { displayName, groupOf, shortTime } from '../util.ts';

const SWIPE_COMMIT = 0.32;
/** How far to pull the list down to check for new mail, in px on screen (your finger moves twice that). */
const PULL_COMMIT = 56;

export interface ListProps {
  title: string;
  subtitle: string;
  view: string;
  items: Item[];
  loading: boolean;
  more: boolean;
  activeId: number | null;
  selected: Set<number>;
  labels: Label[];
  query: string;
  searching: boolean;
  stats: { ms?: number; total?: number } | null;
  me: string | null;
  /** In "All accounts": a short name per account id, to tag each message. */
  accountTags?: Record<string, string> | null;
  onQuery: (q: string) => void;
  onSearching: (on: boolean) => void;
  onOpen: (item: Item) => void;
  onToggleSelect: (id: number) => void;
  onClearSelection: () => void;
  onAct: (ids: number[], action: Action) => void;
  onMore: () => void;
  /** Pulled down from the top: check for new mail. */
  onRefresh: () => Promise<void>;
  onMenu: () => void;
  onCompose: () => void;
  headerExtra?: ReactNode;
}

const CHIPS: { label: string; token: string }[] = [
  { label: 'Unread', token: 'is:unread' },
  { label: 'Starred', token: 'is:starred' },
  { label: 'Attachments', token: 'has:attachment' },
  { label: 'Last 30 days', token: 'newer:30d' },
];

function years(): string[] {
  const y = new Date().getFullYear();
  return [y, y - 1, y - 2, y - 3, y - 5].map(String);
}

export function MailList(p: ListProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [focus, setFocus] = useState(false);
  const [compactFab, setCompactFab] = useState(false);

  const pull = usePullDown(listRef, !p.searching && !p.selected.size, p.onRefresh);

  // Infinite scroll.
  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    setCompactFab(el.scrollTop > 80);
    if (p.more && !p.loading && el.scrollTop + el.clientHeight > el.scrollHeight - 900) p.onMore();
  };

  useEffect(() => {
    listRef.current?.scrollTo({ top: 0 });
  }, [p.view, p.searching]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === '/' && !(e.target as HTMLElement).closest('input, textarea')) {
        e.preventDefault();
        p.onSearching(true);
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  });

  const hasToken = (t: string) => p.query.split(/\s+/).includes(t);
  const toggleToken = (t: string, group?: RegExp) => {
    let parts = p.query.split(/\s+/).filter(Boolean);
    if (parts.includes(t)) parts = parts.filter((x) => x !== t);
    else {
      if (group) parts = parts.filter((x) => !group.test(x));
      parts.push(t);
    }
    p.onSearching(true);
    p.onQuery(parts.join(' ') + ' ');
    inputRef.current?.focus();
  };

  const groups: { name: string; items: Item[] }[] = [];
  if (!p.searching || !p.query.trim()) {
    for (const it of p.items) {
      const g = groupOf(it.date);
      if (!groups.length || groups[groups.length - 1].name !== g) groups.push({ name: g, items: [] });
      groups[groups.length - 1].items.push(it);
    }
  } else groups.push({ name: '', items: p.items });

  const sel = p.selected.size > 0;
  return (
    <>
      {/* The selection bar sits on top of the usual header instead of replacing it, so the header keeps its
          height and the list doesn't jump under your finger when a long press starts selecting. */}
      <div className={`topbar ${sel ? 'selecting' : ''}`}>
        {sel && (
          <div className="selbar">
            <button className="icon-btn" onClick={p.onClearSelection} aria-label="Clear selection">
              <X size={20} />
            </button>
            <span className="n">{p.selected.size} selected</span>
            <SelectionActions view={p.view} ids={[...p.selected]} onAct={p.onAct} />
          </div>
        )}
        {
          <>
            {!p.searching && (
              <div className="topbar-row">
                <button className="icon-btn menu-btn" onClick={p.onMenu} aria-label="Menu">
                  <Menu size={22} />
                </button>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="view-title">{p.title}</div>
                  <div className="view-sub">{p.subtitle}</div>
                </div>
                {p.headerExtra}
              </div>
            )}
            <div className={`searchbar ${focus || p.searching ? 'focus' : ''}`} onClick={() => inputRef.current?.focus()}>
              {p.searching ? (
                <button
                  className="icon-btn"
                  style={{ width: 30, height: 30, marginLeft: -6 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    p.onQuery('');
                    p.onSearching(false);
                    inputRef.current?.blur();
                  }}
                  aria-label="Close search"
                >
                  <X size={18} />
                </button>
              ) : (
                <Search size={18} />
              )}
              <input
                ref={inputRef}
                value={p.query}
                placeholder="Search all your mail"
                onFocus={() => {
                  setFocus(true);
                  p.onSearching(true);
                }}
                onBlur={() => setFocus(false)}
                onChange={(e) => p.onQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    p.onQuery('');
                    p.onSearching(false);
                    inputRef.current?.blur();
                  }
                }}
                enterKeyHint="search"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
              />
              {!p.searching && <span className="kbd">/</span>}
            </div>
            {p.searching && (
              <div className="chips">
                {CHIPS.map((c) => (
                  <button key={c.token} className={`chip ${hasToken(c.token) ? 'on' : ''}`} onClick={() => toggleToken(c.token)}>
                    {c.label}
                  </button>
                ))}
                {years().map((y) => (
                  <button key={y} className={`chip ${hasToken(`year:${y}`) ? 'on' : ''}`} onClick={() => toggleToken(`year:${y}`, /^year:/)}>
                    {y}
                  </button>
                ))}
                <button className={`chip ${hasToken('in:anywhere') ? 'on' : ''}`} onClick={() => toggleToken('in:anywhere')}>
                  Include spam & deleted
                </button>
              </div>
            )}
          </>
        }
      </div>
      {p.searching && p.query.trim() && p.stats && (
        <div className="search-stats">
          <Zap size={13} className="zap" />
          <span>
            <b>{(p.stats.total ?? p.items.length).toLocaleString()}</b> {p.stats.total === 1 ? 'match' : 'matches'} in <b>{p.stats.ms ?? 0} ms</b>
          </span>
        </div>
      )}
      <div className="list" ref={listRef} onScroll={onScroll}>
        <div className={`pull ${pull.dragging ? '' : 'settle'}`} style={{ height: pull.height }} role="status" aria-label={pull.busy ? 'Checking for new mail' : undefined}>
          <RefreshCw
            size={20}
            className={pull.busy ? 'spin' : undefined}
            style={pull.busy ? undefined : { transform: `rotate(${pull.height * 4}deg)`, opacity: Math.min(1, pull.height / PULL_COMMIT) }}
          />
        </div>
        {p.loading && !p.items.length ? (
          Array.from({ length: 8 }, (_, i) => <div key={i} className="skeleton" style={{ opacity: 1 - i * 0.1 }} />)
        ) : !p.items.length ? (
          <Empty view={p.view} searching={p.searching && !!p.query.trim()} />
        ) : (
          groups.map((g) => (
            <section key={g.name || 'results'}>
              {g.name && <div className="group-head">{g.name}</div>}
              {g.items.map((it) => (
                <Row
                  key={it.id}
                  item={it}
                  me={p.me}
                  accountTag={p.accountTags?.[it.account] ?? null}
                  view={p.view}
                  active={p.activeId === it.id}
                  selected={p.selected.has(it.id)}
                  selecting={sel}
                  labels={p.labels}
                  onOpen={p.onOpen}
                  onToggle={p.onToggleSelect}
                  onAct={p.onAct}
                />
              ))}
            </section>
          ))
        )}
        {p.more && (
          <div className="more-loader">
            <Loader2 className="spin" size={20} />
          </div>
        )}
      </div>
      {!sel && (
        <button className={`fab ${compactFab ? 'compact' : ''}`} onClick={p.onCompose}>
          <SquarePen size={21} />
          <span>Compose</span>
        </button>
      )}
    </>
  );
}

/** Pull the list down from its top to refresh. Sideways moves are left to the rows' own swipes. */
function usePullDown(ref: React.RefObject<HTMLDivElement | null>, enabled: boolean, onRefresh: () => Promise<void>) {
  const [height, setHeight] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const now = useRef({ enabled, onRefresh, busy });
  now.current = { enabled, onRefresh, busy };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let from: { x: number; y: number } | null = null;
    let pulling = false;
    let h = 0;
    const start = (e: TouchEvent) => {
      pulling = false;
      from = now.current.enabled && !now.current.busy && e.touches.length === 1 && el.scrollTop <= 0 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
    };
    const move = (e: TouchEvent) => {
      if (!from) return;
      const dx = e.touches[0].clientX - from.x;
      const dy = e.touches[0].clientY - from.y;
      if (!pulling) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (dy <= Math.abs(dx) || !now.current.enabled) return void (from = null);
        pulling = true;
        setDragging(true);
      }
      if (e.cancelable) e.preventDefault(); // or the browser scrolls instead
      h = Math.max(0, Math.min(PULL_COMMIT * 1.5, dy / 2));
      setHeight(h);
    };
    const end = (e: TouchEvent) => {
      from = null;
      if (!pulling) return;
      pulling = false;
      setDragging(false);
      if (e.type === 'touchcancel' || h < PULL_COMMIT) return setHeight(0);
      setHeight(PULL_COMMIT);
      setBusy(true);
      now.current.onRefresh().finally(() => (setBusy(false), setHeight(0)));
    };
    el.addEventListener('touchstart', start, { passive: true });
    el.addEventListener('touchmove', move, { passive: false });
    el.addEventListener('touchend', end);
    el.addEventListener('touchcancel', end);
    return () => {
      el.removeEventListener('touchstart', start);
      el.removeEventListener('touchmove', move);
      el.removeEventListener('touchend', end);
      el.removeEventListener('touchcancel', end);
    };
  }, [ref]);

  return { height, dragging, busy };
}

const isSpamView = (v: string) => v === 'spam' || (v.startsWith('spam:') && v !== 'spam:rescued');

function SelectionActions({ view, ids, onAct }: { view: string; ids: number[]; onAct: (ids: number[], a: Action) => void }) {
  return (
    <>
      {view === 'deleted' ? (
        <button className="icon-btn" title="Restore" onClick={() => onAct(ids, 'restore')}>
          <RotateCcw size={19} />
        </button>
      ) : (
        <>
          {view === 'archive' ? (
            <button className="icon-btn" title="Move to inbox" onClick={() => onAct(ids, 'unarchive')}>
              <ArchiveRestore size={19} />
            </button>
          ) : (
            <button className="icon-btn" title="Archive" onClick={() => onAct(ids, 'archive')}>
              <Archive size={19} />
            </button>
          )}
          <button className="icon-btn" title={isSpamView(view) ? 'Not spam' : 'Spam'} onClick={() => onAct(ids, isSpamView(view) ? 'notspam' : 'spam')}>
            {isSpamView(view) ? <Inbox size={19} /> : <ShieldAlert size={19} />}
          </button>
          <button className="icon-btn" title="Delete" onClick={() => onAct(ids, 'delete')}>
            <Trash2 size={19} />
          </button>
        </>
      )}
      <button className="icon-btn" title="Mark read" onClick={() => onAct(ids, 'read')}>
        <MailOpenIcon />
      </button>
    </>
  );
}

function MailOpenIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0l8 6Z" />
      <path d="m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10" />
    </svg>
  );
}

function Empty({ view, searching }: { view: string; searching: boolean }) {
  const [title, text, Icon] = searching
    ? ['Nothing found', 'Try fewer words, or include spam and deleted mail.', Search]
    : view === 'inbox'
      ? ['Inbox zero', 'Nothing new. Go outside, it’s lovely.', Inbox]
      : view === 'spam'
        ? ['No spam', 'Your filter is keeping things clean.', ShieldAlert]
        : view === 'starred'
          ? ['No stars yet', 'Star the messages you want to come back to.', Star]
          : ['Nothing here', '', Archive];
  return (
    <div className="empty">
      <div className="empty-art">
        <Icon size={38} strokeWidth={1.6} />
      </div>
      <h3>{title}</h3>
      <div>{text}</div>
    </div>
  );
}

let lastTouch = 0;
const touchedLately = () => Date.now() - lastTouch < 1500;

/** One message in the list. Swipe right to archive, left to delete (touch or mouse drag). */
function Row(props: {
  item: Item;
  me: string | null;
  accountTag: string | null;
  view: string;
  active: boolean;
  selected: boolean;
  selecting: boolean;
  labels: Label[];
  onOpen: (i: Item) => void;
  onToggle: (id: number) => void;
  onAct: (ids: number[], a: Action) => void;
}) {
  const { item: it } = props;
  const ref = useRef<HTMLDivElement>(null);
  const [dx, setDx] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'swiping' | 'settle' | 'gone'>('idle');
  const start = useRef<{ x: number; y: number; t: number; locked: null | 'x' | 'y' } | null>(null);
  const longPress = useRef<number | null>(null);
  const moved = useRef(false);

  const rightAction: Action | null = isSpamView(props.view) ? 'notspam' : props.view === 'deleted' ? 'restore' : props.view === 'archive' ? 'unarchive' : props.view === 'inbox' || props.view === 'starred' ? 'archive' : null;
  const leftAction: Action = props.view === 'deleted' ? 'restore' : 'delete';

  const down = (x: number, y: number) => {
    start.current = { x, y, t: Date.now(), locked: null };
    moved.current = false;
    longPress.current = window.setTimeout(() => {
      if (!moved.current) {
        navigator.vibrate?.(12);
        props.onToggle(it.id);
        start.current = null;
        moved.current = true; // so the click that follows doesn't toggle it back
      }
    }, 480);
  };
  const move = (x: number, y: number, e?: { preventDefault(): void; cancelable?: boolean }) => {
    const s = start.current;
    if (!s) return;
    const ddx = x - s.x;
    const ddy = y - s.y;
    if (Math.abs(ddx) > 6 || Math.abs(ddy) > 6) {
      moved.current = true;
      if (longPress.current) clearTimeout(longPress.current);
    }
    if (!s.locked && (Math.abs(ddx) > 10 || Math.abs(ddy) > 10)) s.locked = Math.abs(ddx) > Math.abs(ddy) * 1.2 ? 'x' : 'y';
    if (s.locked !== 'x' || props.selecting) return;
    if (e?.cancelable) e.preventDefault();
    let v = ddx;
    if (v > 0 && !rightAction) v = v * 0.25;
    setDx(v);
    setPhase('swiping');
  };
  const up = () => {
    if (longPress.current) clearTimeout(longPress.current);
    const s = start.current;
    start.current = null;
    if (!s || s.locked !== 'x') {
      setPhase('idle');
      return;
    }
    const w = ref.current?.offsetWidth ?? 360;
    const fast = Math.abs(dx) / Math.max(Date.now() - s.t, 1) > 0.7;
    const commit = Math.abs(dx) > w * SWIPE_COMMIT || (fast && Math.abs(dx) > 60);
    const action = dx > 0 ? rightAction : leftAction;
    if (commit && action) {
      setPhase('settle');
      setDx(dx > 0 ? w * 1.1 : -w * 1.1);
      navigator.vibrate?.(8);
      setTimeout(() => props.onAct([it.id], action), 220);
    } else {
      setPhase('settle');
      setDx(0);
    }
  };

  const progress = Math.min(Math.abs(dx) / ((ref.current?.offsetWidth ?? 360) * SWIPE_COMMIT), 1);
  const labelObjs = it.labels.map((id) => props.labels.find((l) => l.id === id)).filter((l): l is Label => !!l);
  const who = props.view === 'sent' || (props.me && it.from.addr === props.me) ? it.to[0] ?? it.from : it.from;
  const whoName = props.view === 'sent' ? `To: ${displayName(who)}` : displayName(who);

  return (
    <div className="row-wrap" ref={ref}>
      {dx !== 0 && (
        <div className={`row-under ${dx > 0 ? 'right' : 'left'}`}>
          {dx > 0 ? (
            <span className="u" style={{ transform: `scale(${0.8 + progress * 0.3})`, opacity: 0.5 + progress / 2 }}>
              {rightAction === 'notspam' ? <Inbox size={20} /> : rightAction === 'restore' || rightAction === 'unarchive' ? <RotateCcw size={20} /> : <Archive size={20} />}
              {rightAction === 'notspam' ? 'Not spam' : rightAction === 'unarchive' ? 'Inbox' : rightAction === 'restore' ? 'Restore' : 'Archive'}
            </span>
          ) : (
            <span className="u" style={{ transform: `scale(${0.8 + progress * 0.3})`, opacity: 0.5 + progress / 2 }}>
              {leftAction === 'restore' ? 'Restore' : 'Delete'}
              {leftAction === 'restore' ? <RotateCcw size={20} /> : <Trash2 size={20} />}
            </span>
          )}
        </div>
      )}
      <div
        className={`row ${it.seen ? '' : 'unread'} ${props.active ? 'active' : ''} ${props.selected ? 'selected' : ''} ${phase === 'swiping' ? 'swiping' : phase === 'settle' ? 'settle' : ''}`}
        style={{ transform: dx ? `translateX(${dx}px)` : undefined }}
        onTouchStart={(e) => ((lastTouch = Date.now()), down(e.touches[0].clientX, e.touches[0].clientY))}
        onTouchMove={(e) => move(e.touches[0].clientX, e.touches[0].clientY)}
        onTouchEnd={() => ((lastTouch = Date.now()), up())}
        onTouchCancel={up}
        // Browsers follow a touch with made-up mouse events; those would restart the press and undo a long-press select.
        onMouseDown={(e) => e.button === 0 && !touchedLately() && down(e.clientX, e.clientY)}
        onMouseMove={(e) => start.current && !touchedLately() && move(e.clientX, e.clientY)}
        onMouseUp={() => !touchedLately() && up()}
        onMouseLeave={() => start.current && !touchedLately() && up()}
        onClick={() => {
          if (moved.current) return;
          if (props.selecting) props.onToggle(it.id);
          else props.onOpen(it);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          // Phones fire this on a long press too, which the timer above already handled (and by then
          // the finger may be over another row); only a mouse right-click selects here.
          if (touchedLately()) return;
          props.onToggle(it.id);
        }}
      >
        {!it.seen && <span className="unread-dot" />}
        <Avatar
          who={who}
          checked={props.selected}
          onClick={(e) => {
            e.stopPropagation();
            props.onToggle(it.id);
          }}
        />
        <div className="row-main">
          <div className="row-top">
            <span className="row-from">{whoName}</span>
            {it.flagged && <Star size={14} fill="currentColor" className="star-mini" />}
            <span className="row-time">{shortTime(it.date)}</span>
          </div>
          <div className="row-subject">{it.hit?.subject ? <Marked text={it.hit.subject} /> : it.subject || '(no subject)'}</div>
          <div className="row-snippet">{it.hit?.body ? <Marked text={it.hit.body} /> : it.snippet}</div>
          <div className="row-meta">
            {props.accountTag && <span className="pill acct">{props.accountTag}</span>}
            {it.spam && !isSpamView(props.view) && <span className="pill spam">Spam</span>}
            {it.attachments > 0 && (
              <span className="pill file">
                <Paperclip size={12} /> {it.attachments}
              </span>
            )}
            {labelObjs.map((l) => (
              <LabelPill key={l.id} label={l} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
