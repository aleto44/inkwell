import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, FilePen, Plus, RefreshCw } from 'lucide-react';
import {
  api, doAction, getStatus, listMessages, post, token, whenSignedOut, type Action, type Full, type Item, type Status,
} from './api.ts';
import { MailList } from './ui/MailList.tsx';
import { Reader } from './ui/Reader.tsx';
import { Sidebar } from './ui/Sidebar.tsx';
import { Compose, type Draft } from './ui/Compose.tsx';
import { Settings, type Theme } from './ui/Settings.tsx';
import { SpamFilters } from './ui/SpamFilters.tsx';
import { Pair } from './ui/Pair.tsx';
import { Sheet } from './ui/bits.tsx';
import { displayName, longTime, replyAllList, uid, viewTitle } from './util.ts';
import { Logo } from './ui/bits.tsx';

// History entries the app made carry this state. When the phone reopens the app straight onto a message, Settings or
// Spam filters (a cold start at /m/123), there is no list behind it in history, so Back (ours or the phone's) had
// nowhere to go. Rebuild the stack once: the list, then the page we started on. A reload keeps INK, so it's skipped.
const INK = { ink: 1 };
if (location.pathname !== '/' && !(history.state as { ink?: number } | null)?.ink) {
  const here = location.pathname + location.search + location.hash;
  history.replaceState(INK, '', '/');
  history.pushState(INK, '', here);
}

const INVERSE: Partial<Record<Action, Action>> = {
  archive: 'unarchive', unarchive: 'archive', delete: 'restore', restore: 'delete', spam: 'notspam', notspam: 'spam',
};
const DONE: Partial<Record<Action, string>> = {
  archive: 'Archived', unarchive: 'Moved to inbox', delete: 'Deleted', restore: 'Restored', spam: 'Marked as spam', notspam: 'Not spam',
};

/** Whether an action takes messages out of the view you're looking at. */
function leavesView(view: string, a: Action): boolean {
  if (a === 'delete') return view !== 'deleted' && view !== 'anywhere';
  if (a === 'restore') return view === 'deleted';
  if (a === 'spam') return view === 'spam:rescued' || (!view.startsWith('spam') && view !== 'anywhere' && view !== 'deleted');
  if (a === 'notspam') return view === 'spam' || (view.startsWith('spam:') && view !== 'spam:rescued');
  if (a === 'archive') return view === 'inbox';
  if (a === 'unarchive') return view === 'archive';
  if (a === 'unstar') return view === 'starred';
  return false;
}

function patchItem(i: Item, a: Action): Item {
  switch (a) {
    case 'read': return { ...i, seen: true };
    case 'unread': return { ...i, seen: false };
    case 'star': return { ...i, flagged: true };
    case 'unstar': return { ...i, flagged: false };
    case 'archive': return { ...i, archived: true };
    case 'unarchive': return { ...i, archived: false };
    case 'delete': return { ...i, deleted: true };
    case 'restore': return { ...i, deleted: false };
    case 'spam': return { ...i, spam: true };
    case 'notspam': return { ...i, spam: false };
    default: return i;
  }
}

function useMedia(q: string): boolean {
  const [m, setM] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const mq = matchMedia(q);
    const on = () => setM(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [q]);
  return m;
}

function applyTheme(t: Theme) {
  const light = t === 'light' || (t === 'system' && matchMedia('(prefers-color-scheme: light)').matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', light ? '#f6f5fb' : '#08090f');
}

const quote = (m: Full) => `\n\nOn ${longTime(m.date)}, ${displayName(m.from)} <${m.from.addr}> wrote:\n` + m.text.split('\n').map((l) => `> ${l}`).join('\n');
const prefixed = (prefix: string, s: string) => (new RegExp(`^${prefix}:`, 'i').test(s.trim()) ? s : `${prefix}: ${s}`);

export function App() {
  const [authed, setAuthed] = useState(!!token());
  useEffect(() => whenSignedOut(() => setAuthed(false)), []);
  const [theme, setThemeState] = useState<Theme>(() => (localStorage.getItem('inkwell.theme') as Theme) || 'dark');
  useEffect(() => {
    applyTheme(theme);
    localStorage.setItem('inkwell.theme', theme);
    if (theme !== 'system') return;
    const mq = matchMedia('(prefers-color-scheme: light)');
    const on = () => applyTheme('system');
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [theme]);

  if (!authed) return <Pair onPaired={() => setAuthed(true)} />;
  return <Mail theme={theme} onTheme={setThemeState} />;
}

function Mail({ theme, onTheme }: { theme: Theme; onTheme: (t: Theme) => void }) {
  const wide = useMedia('(min-width: 1000px)');
  const [status, setStatus] = useState<Status | null>(null);
  // Which account the views show: an account id, or 'all'. Remembered per device.
  const [account, setAccountState] = useState(() => localStorage.getItem('inkwell.account') || 'main');
  const accountRef = useRef(account);
  accountRef.current = account;
  const [screen, setScreen] = useState<'mail' | 'settings' | 'filters'>(() =>
    location.pathname === '/settings' ? 'settings' : location.pathname === '/filters' ? 'filters' : 'mail',
  );
  // The title of a view opened from the Spam filters page ("Hidden by: x").
  const [customTitle, setCustomTitle] = useState<string | null>(null);
  const [view, setView] = useState('inbox');
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [items, setItems] = useState<Item[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('inkwell.inbox') ?? '[]');
    } catch {
      return [];
    }
  });
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState<{ ms?: number; total?: number } | null>(null);
  const [openId, setOpenId] = useState<number | null>(() => {
    const m = location.pathname.match(/^\/m\/(\d+)/);
    return m ? Number(m[1]) : null;
  });
  const [leaving, setLeaving] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [compose, setCompose] = useState<Draft | null>(null);
  const [toast, setToast] = useState<{ text: string; undo?: () => void; id: number } | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [labelFor, setLabelFor] = useState<number[] | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [draftsOpen, setDraftsOpen] = useState(false);
  const reqId = useRef(0);
  const me = (account !== 'all' ? status?.accounts.find((a) => a.id === account)?.address : null) ?? status?.sync.address ?? null;

  const effView = searching && query.trim() ? 'all' : view;
  const effQuery = searching ? query : '';

  const showToast = useCallback((text: string, undo?: () => void) => {
    const id = Date.now();
    setToast({ text, undo, id });
    setTimeout(() => setToast((t) => (t?.id === id ? null : t)), undo ? 6000 : 3200);
  }, []);

  const refreshStatus = useCallback(() => getStatus(accountRef.current).then(setStatus).catch(() => {}), []);
  const loadDrafts = useCallback(() => api<Draft[]>('/api/drafts').then(setDrafts).catch(() => {}), []);

  // ── Loading the list ──
  const load = useCallback(
    async (mode: 'reset' | 'more' | 'refresh') => {
      const my = ++reqId.current;
      if (mode !== 'refresh') setLoading(true);
      try {
        const page = await listMessages(effView, effQuery.trim(), mode === 'more' ? cursor : null, account);
        if (my !== reqId.current) return;
        if (mode === 'more') setItems((old) => [...old, ...page.items.filter((n) => !old.some((o) => o.id === n.id))]);
        else if (mode === 'refresh') {
          setItems((old) => {
            const last = page.items[page.items.length - 1];
            const older = last ? old.filter((o) => o.date < last.date && !page.items.some((n) => n.id === o.id)) : [];
            return [...page.items, ...(page.cursor ? older : [])];
          });
        } else setItems(page.items);
        if (mode !== 'refresh' || !cursor) setCursor(page.cursor);
        setStats({ ms: page.ms, total: page.total });
        if (effView === 'inbox' && !effQuery && mode !== 'more' && account === 'main') localStorage.setItem('inkwell.inbox', JSON.stringify(page.items.slice(0, 30)));
      } catch {
        /* offline: keep what we have */
      } finally {
        if (my === reqId.current) setLoading(false);
      }
    },
    [effView, effQuery, cursor, account],
  );

  // Pull down, or the ↻ button: ask the provider now, and show what came.
  const [checking, setChecking] = useState(false);
  const loadRef = useRef(load);
  loadRef.current = load;
  const checkMail = useCallback(async () => {
    setChecking(true);
    try {
      const r = await post<{ checked: boolean }>('/api/sync');
      if (!r.checked) showToast("Your mail provider isn't answering. Still trying.");
    } catch {
      showToast("Couldn't reach the server");
    }
    await loadRef.current('refresh');
    refreshStatus();
    setChecking(false);
  }, [showToast, refreshStatus]);

  useEffect(() => {
    const t = setTimeout(() => load('reset'), effQuery ? 110 : 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effView, effQuery, account]);

  // Status every few seconds; new mail refreshes the list.
  const lastSeen = useRef('');
  useEffect(() => {
    refreshStatus();
    loadDrafts();
    const tick = () => {
      if (document.hidden) return;
      getStatus(accountRef.current)
        .then((s) => {
          setStatus(s);
          const sig = `${s.sync.lastRound}:${s.counts.total}:${s.counts.inbox}`;
          if (lastSeen.current && sig !== lastSeen.current) load('refresh');
          lastSeen.current = sig;
        })
        .catch(() => {});
    };
    const iv = setInterval(tick, 8000);
    const vis = () => !document.hidden && (tick(), load('refresh'));
    document.addEventListener('visibilitychange', vis);
    return () => {
      clearInterval(iv);
      document.removeEventListener('visibilitychange', vis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  // ── Navigation (the phone's back button closes things) ──
  useEffect(() => {
    const pop = () => {
      const m = location.pathname.match(/^\/m\/(\d+)/);
      if (m) setOpenId(Number(m[1]));
      else closeReader(false);
      setScreen(location.pathname === '/settings' ? 'settings' : location.pathname === '/filters' ? 'filters' : 'mail');
    };
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  });

  const openItem = (it: Item) => {
    if (openId === it.id) return;
    history[openId != null ? 'replaceState' : 'pushState'](INK, '', `/m/${it.id}`);
    setLeaving(false);
    setOpenId(it.id);
  };

  const closeReader = (viaHistory = true) => {
    if (openId == null) return;
    if (viaHistory && location.pathname.startsWith('/m/')) {
      history.back();
      return;
    }
    if (wide) setOpenId(null);
    else {
      setLeaving(true);
      setTimeout(() => (setOpenId(null), setLeaving(false)), 230);
    }
  };

  const switchAccount = (id: string) => {
    localStorage.setItem('inkwell.account', id);
    setAccountState(id);
    accountRef.current = id;
    setItems([]);
    refreshStatus();
    goView(view.startsWith('folder:') ? 'inbox' : view);
  };

  // An account that's gone (or a single account) falls back to the main one.
  useEffect(() => {
    if (!status) return;
    if (account !== 'all' && !status.accounts.some((a) => a.id === account)) switchAccount('main');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const fromAccount = (id?: string) => id ?? (account === 'all' ? 'main' : account);

  const goView = (v: string, title: string | null = null) => {
    setScreen('mail');
    setCustomTitle(title);
    setDrawer(false);
    setSelected(new Set());
    setSearching(false);
    setQuery('');
    if (location.pathname !== '/') history.replaceState(INK, '', '/');
    setOpenId(null);
    if (v !== view) {
      setItems([]);
      setView(v);
    } else load('reset');
  };

  // ── Actions ──
  const act = useCallback(
    async (ids: number[], action: Action, label?: number) => {
      if (!ids.length) return;
      const leaves = leavesView(effView, action);
      const before = items;
      let nextOpen: Item | null = null;
      if (leaves) {
        if (openId != null && ids.includes(openId)) {
          const idx = items.findIndex((i) => i.id === openId);
          nextOpen = items.slice(idx + 1).find((i) => !ids.includes(i.id)) ?? null;
        }
        setItems(items.filter((i) => !ids.includes(i.id)));
      } else setItems(items.map((i) => (ids.includes(i.id) ? patchItem(i, action) : i)));
      setSelected(new Set());
      if (leaves && openId != null && ids.includes(openId)) {
        if (wide && nextOpen) {
          history.replaceState(INK, '', `/m/${nextOpen.id}`);
          setOpenId(nextOpen.id);
        } else closeReader();
      }
      try {
        await doAction(ids, action, label);
        refreshStatus();
        const inv = INVERSE[action];
        if (DONE[action]) {
          const undo = async () => {
            // Put them back at once: a refresh only fetches the first page, so a message from further down
            // the list wouldn't come back until a full reload.
            const back = before.filter((i) => ids.includes(i.id));
            if (leaves) setItems((cur) => [...cur.filter((i) => !ids.includes(i.id)), ...back].sort((x, y) => y.date - x.date));
            try {
              await doAction(ids, inv!);
              if (!leaves) setItems((cur) => cur.map((i) => back.find((b) => b.id === i.id) ?? i));
              else load('refresh'); // in case a refresh that started before the undo dropped them again
            } catch (e) {
              if (leaves) setItems((cur) => cur.filter((i) => !ids.includes(i.id)));
              showToast((e as Error).message);
            }
            refreshStatus();
          };
          showToast(`${DONE[action]}${ids.length > 1 ? ` · ${ids.length}` : ''}`, inv ? undo : undefined);
        }
        if (action === 'spam' || action === 'notspam') setTimeout(() => load('refresh'), 400);
      } catch (e) {
        setItems(before);
        showToast((e as Error).message);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, effView, openId, wide],
  );

  const addRule = async (rule: { action: 'spam' | 'notspam'; field: 'from' | 'domain'; value: string }) => {
    try {
      await post('/api/rules', rule);
      // The server has already applied it; take the messages it moves out of this view off the list now
      // (a refresh only re-reads the first page) and close the message, back to where you came from.
      const v = rule.value.trim().toLowerCase().replace(/^@/, '');
      const hits = (i: Item) => {
        const a = i.from.addr.toLowerCase();
        return rule.field === 'from' ? a === v : a.endsWith(`@${v}`) || a.endsWith(`.${v}`); // as the server matches it
      };
      if (leavesView(effView, rule.action)) {
        const gone = items.filter(hits).length;
        setItems((cur) => cur.filter((i) => !hits(i)));
        setSelected(new Set());
        if (openId != null) closeReader();
        showToast(
          rule.action === 'spam'
            ? `Spam from ${rule.value}, from now on${gone ? ` · ${gone} hidden` : ''}`
            : `${rule.value} is never spam${gone ? ` · ${gone} back in your inbox` : ''}`,
        );
      } else showToast(rule.action === 'spam' ? `Spam from ${rule.value}, from now on` : `${rule.value} is never spam`);
      load('refresh');
      refreshStatus();
    } catch (e) {
      showToast((e as Error).message);
    }
  };

  const openDraft = (d: Draft) => {
    // On a phone the message takes over the sheet's history entry: Back then goes to the list, not to the sheet.
    if (!wide) history.replaceState({ ...history.state, sheet: undefined, compose: 'next' }, '');
    setDraftsOpen(false);
    setCompose(d);
  };

  const startReply = (m: Full, mode: 'reply' | 'all' | 'forward') => {
    const refs = [m.refs, m.messageId].filter(Boolean).join(' ');
    if (mode === 'forward') {
      const head = `\n\n---------- Forwarded message ----------\nFrom: ${displayName(m.from)} <${m.from.addr}>\nDate: ${longTime(m.date)}\nSubject: ${m.subject}\nTo: ${m.to.map((a) => a.addr).join(', ')}\n\n`;
      setCompose({ id: uid(), account: fromAccount(m.account), to: [], cc: [], bcc: [], subject: prefixed('Fwd', m.subject), text: head + m.text, forwardId: m.id, forwardFiles: m.files });
      return;
    }
    const replyTo = m.replyTo ? { name: '', addr: m.replyTo } : m.from;
    const sentByMe = me && m.from.addr === me;
    const to = sentByMe ? m.to : [replyTo];
    const cc = mode === 'all' ? replyAllList(m, me).filter((a) => !to.some((t) => t.addr === a.addr)) : [];
    setCompose({ id: uid(), account: fromAccount(m.account), to, cc, bcc: [], subject: prefixed('Re', m.subject), text: quote(m), inReplyTo: m.messageId, references: refs, replyToId: m.id });
  };

  // Keyboard shortcuts (with a keyboard).
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (compose || (e.target as HTMLElement).closest('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return;
      const idx = items.findIndex((i) => i.id === openId);
      const go = (d: number) => {
        const n = items[Math.max(0, Math.min(items.length - 1, (idx < 0 ? -1 : idx) + d))];
        if (n) openItem(n);
      };
      const id = openId != null ? [openId] : [...selected];
      switch (e.key) {
        case 'j': return go(1);
        case 'k': return go(-1);
        case 'e': return act(id, effView === 'archive' ? 'unarchive' : 'archive');
        case '#': return act(id, 'delete');
        case '!': return act(id, 'spam');
        case 's': { const it = items.find((i) => i.id === openId); return it && act(id, it.flagged ? 'unstar' : 'star'); }
        case 'u': return openId != null ? closeReader() : undefined;
        case 'c': e.preventDefault(); return setCompose({ id: uid(), account: fromAccount(), to: [], cc: [], bcc: [], subject: '', text: '' });
        case 'l': return id.length ? setLabelFor(id) : undefined;
        case 'Escape': return selected.size ? setSelected(new Set()) : openId != null ? closeReader() : undefined;
      }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  });

  const title = useMemo(() => customTitle ?? viewTitle(view, status?.labels ?? [], status?.folders ?? []), [view, status, customTitle]);
  const subtitle = (() => {
    const sel = account === 'all' ? null : status?.accounts.find((x) => x.id === account);
    const s = sel ? { state: sel.state, progress: sel.progress, address: sel.address } : status?.sync;
    if (!s) return '';
    const who = (status?.accounts.length ?? 0) > 1 ? (account === 'all' ? 'All accounts' : (sel?.address ?? '')) : '';
    if (s.state === 'no-account') return 'No mail account set up yet';
    if (view === 'spam:rescued') return "Yahoo called these spam; they're in your inbox";
    if (view.startsWith('spam:')) return 'Hidden as spam. "Not spam" brings one back.';
    if (s.progress && s.progress.total) return `Downloading your mail · ${Math.round((s.progress.done / s.progress.total) * 100)}%`;
    if (view === 'inbox') return (status!.counts.inbox ? `${status!.counts.inbox.toLocaleString()} unread` : 'All caught up') + (who ? ` · ${who}` : '');
    return s.address ?? '';
  })();

  const sidebar = (
    <Sidebar
      status={status}
      view={view}
      screen={screen}
      drafts={drafts.length}
      account={account}
      onAccount={(id) => (setDrawer(false), switchAccount(id))}
      onView={goView}
      onCompose={() => (setDrawer(false), setCompose({ id: uid(), account: fromAccount(), to: [], cc: [], bcc: [], subject: '', text: '' }))}
      onDrafts={() => (setDrawer(false), loadDrafts(), setDraftsOpen(true))}
      onFilters={() => {
        setDrawer(false);
        setOpenId(null);
        setCustomTitle(null);
        history.pushState(INK, '', '/filters');
        setScreen('filters');
      }}
      onSettings={() => {
        setDrawer(false);
        setOpenId(null);
        history.pushState(INK, '', '/settings');
        setScreen('settings');
      }}
    />
  );

  const readerOpen = openId != null && screen === 'mail';
  return (
    <>
      <div className="aurora" />
      <div className={`app ${!readerOpen && wide && screen === 'mail' ? '' : ''} ${screen !== 'mail' ? 'no-reader' : ''}`}>
        <aside className="pane sidebar">{sidebar}</aside>
        {screen === 'filters' ? (
          <SpamFilters
            status={status}
            onMenu={() => setDrawer(true)}
            onOpenView={(v, t) => {
              history.pushState(INK, '', '/');
              goView(v, t);
            }}
            onChanged={() => (refreshStatus(), load('refresh'))}
            toast={showToast}
          />
        ) : screen === 'settings' ? (
          <Settings
            status={status}
            theme={theme}
            onTheme={onTheme}
            onMenu={() => setDrawer(true)}
            onBack={() => goView(view)}
            onChanged={() => (refreshStatus(), load('refresh'))}
            toast={showToast}
            onOpenFilters={() => {
              history.pushState(INK, '', '/filters');
              setScreen('filters');
            }}
          />
        ) : (
          <>
            <main className="pane list-pane">
              <MailList
                title={title}
                subtitle={subtitle}
                view={effView}
                items={items}
                loading={loading}
                more={!!cursor}
                activeId={openId}
                selected={selected}
                labels={status?.labels ?? []}
                query={query}
                searching={searching}
                stats={stats}
                me={me}
                accountTags={account === 'all' && (status?.accounts.length ?? 0) > 1 ? Object.fromEntries((status?.accounts ?? []).map((a) => [a.id, a.address?.split('@')[0] ?? a.id])) : null}
                onQuery={setQuery}
                onSearching={setSearching}
                onOpen={openItem}
                onToggleSelect={(id) => {
                  const n = new Set(selected);
                  if (n.has(id)) n.delete(id);
                  else n.add(id);
                  setSelected(n);
                }}
                onClearSelection={() => setSelected(new Set())}
                onAct={act}
                onMore={() => load('more')}
                onRefresh={checkMail}
                onMenu={() => setDrawer(true)}
                onCompose={() => setCompose({ id: uid(), account: fromAccount(), to: [], cc: [], bcc: [], subject: '', text: '' })}
                headerExtra={
                  <>
                    {view === 'spam' && items.length > 0 && (
                      <button
                        className="link-btn"
                        onClick={() =>
                          confirm('Delete everything in Spam? (Only here: your provider keeps it.)') &&
                          post('/api/views/spam/empty').then(() => (load('reset'), refreshStatus()))
                        }
                      >
                        Empty
                      </button>
                    )}
                    <button className="icon-btn" title="Check for new mail" disabled={checking} onClick={checkMail}>
                      <RefreshCw size={19} className={checking ? 'spin' : undefined} />
                    </button>
                  </>
                }
              />
            </main>
            {readerOpen ? (
              <Reader
                key={openId}
                id={openId!}
                labels={status?.labels ?? []}
                me={me}
                wide={wide}
                leaving={leaving}
                onClose={() => closeReader()}
                onAct={act}
                onReply={startReply}
                onRule={addRule}
                onLabels={() => setLabelFor([openId!])}
                onItem={openItem}
              />
            ) : (
              wide && (
                <div className="pane reader-empty">
                  <div>
                    <div className="pair-logo" style={{ width: 66, height: 66, borderRadius: 22, margin: '0 auto' }}>
                      <Logo size={34} />
                    </div>
                    <div className="big">{status?.counts.inbox ? `${status.counts.inbox} unread` : 'All caught up'}</div>
                    <div>Pick a message, or search everything you've ever received.</div>
                    <div className="shortcuts" style={{ justifyContent: 'center', display: 'inline-grid' }}>
                      <span className="kbd">/</span> <span>Search</span>
                      <span className="kbd">j k</span> <span>Next, previous</span>
                      <span className="kbd">e</span> <span>Archive</span>
                      <span className="kbd">#</span> <span>Delete</span>
                      <span className="kbd">c</span> <span>Compose</span>
                    </div>
                  </div>
                </div>
              )
            )}
          </>
        )}
      </div>

      {drawer && !wide && (
        <>
          <div className="drawer-scrim" onClick={() => setDrawer(false)} />
          <div className="drawer">{sidebar}</div>
        </>
      )}

      {compose && (
        <Compose
          draft={compose}
          accounts={(status?.accounts ?? []).filter((a) => a.address)}
          covers={!wide}
          onError={(m) => showToast(m)}
          onClose={(r) => {
            setCompose(null);
            if (r.as === 'saved') {
              // In the list right away, also when the connection drops before it can be loaded again.
              setDrafts((l) => [r.draft, ...l.filter((d) => d.id !== r.draft.id)]);
              loadDrafts();
              showToast(`Saved to drafts${r.withoutFiles ? ', without the attachments' : ''}`);
              return;
            }
            (r.gone ?? Promise.resolve()).catch(() => {}).then(loadDrafts);
            if (r.as === 'sent') showToast('Sent ✨');
          }}
        />
      )}

      {labelFor && (
        <LabelSheet
          ids={labelFor}
          items={items}
          status={status}
          onClose={() => setLabelFor(null)}
          onToggle={async (labelId, on) => {
            await act(labelFor, on ? 'label' : 'unlabel', labelId);
          }}
          onCreated={refreshStatus}
        />
      )}

      {draftsOpen && (
        <Sheet onClose={() => setDraftsOpen(false)}>
          <h2>Drafts</h2>
          <p className="sub">Saved as you type, on every device.</p>
          <div className="menu-list">
            {drafts.map((d) => (
              <button key={d.id} className="menu-item" onClick={() => openDraft(d)}>
                <FilePen size={19} />
                <div style={{ minWidth: 0 }}>
                  {d.subject || '(no subject)'}
                  <small>{d.to.map((a) => displayName(a)).join(', ') || 'No recipients yet'}</small>
                </div>
              </button>
            ))}
          </div>
        </Sheet>
      )}

      {toast && (
        <div className="toast-wrap">
          <div className="toast" key={toast.id}>
            <span className="grow">{toast.text}</span>
            {toast.undo && (
              <button
                onClick={() => {
                  toast.undo!();
                  setToast(null);
                }}
              >
                Undo
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}

function LabelSheet(props: {
  ids: number[];
  items: Item[];
  status: Status | null;
  onClose: () => void;
  onToggle: (labelId: number, on: boolean) => Promise<void>;
  onCreated: () => void;
}) {
  const [name, setName] = useState('');
  const initial = props.items.filter((i) => props.ids.includes(i.id));
  const [on, setOn] = useState<Set<number>>(() => new Set(initial.flatMap((i) => i.labels)));
  return (
    <Sheet onClose={props.onClose}>
      <h2>Labels</h2>
      <p className="sub">Only in Inkwell; your provider doesn't see them.</p>
      {props.status?.labels.map((l) => (
        <button
          key={l.id}
          className="label-pick"
          onClick={async () => {
            const next = new Set(on);
            const v = !on.has(l.id);
            if (v) next.add(l.id);
            else next.delete(l.id);
            setOn(next);
            await props.onToggle(l.id, v);
          }}
        >
          <span className="dot" style={{ background: l.color }} />
          {l.name}
          <span className={`checkbox ${on.has(l.id) ? 'on' : ''}`}>{on.has(l.id) && <Check size={14} strokeWidth={3} />}</span>
        </button>
      ))}
      <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
        <input className="input" style={{ flex: 1 }} placeholder="New label" value={name} onChange={(e) => setName(e.target.value)} />
        <button
          className="btn primary"
          disabled={!name.trim()}
          onClick={async () => {
            const l = await post<{ id: number }>('/api/labels', { name });
            setName('');
            props.onCreated();
            setOn(new Set([...on, l.id]));
            await props.onToggle(l.id, true);
          }}
        >
          <Plus size={17} />
        </button>
      </div>
    </Sheet>
  );
}
