import { Archive, FilePen, Folder, Inbox, Mails, Send, Settings, ShieldAlert, ShieldCheck, SquarePen, Star, Trash2, Layers } from 'lucide-react';
import type { Status } from '../api.ts';
import { Logo } from './bits.tsx';
import { avatarStyle } from '../util.ts';
import { relative } from '../util.ts';

const MAIN = [
  { view: 'inbox', name: 'Inbox', icon: Inbox },
  { view: 'starred', name: 'Starred', icon: Star },
  { view: 'sent', name: 'Sent', icon: Send },
  { view: 'archive', name: 'Archive', icon: Archive },
  { view: 'all', name: 'All mail', icon: Mails },
  { view: 'filters', name: 'Spam filters', icon: ShieldCheck },
  { view: 'spam', name: 'Spam', icon: ShieldAlert },
  { view: 'deleted', name: 'Deleted', icon: Trash2 },
];

const SPECIAL = new Set(['\\Inbox', '\\Sent', '\\Junk', '\\Trash', '\\Archive', '\\Drafts']);

export function Sidebar(props: {
  status: Status | null;
  view: string;
  screen: string;
  drafts: number;
  onView: (v: string) => void;
  onCompose: () => void;
  onDrafts: () => void;
  onSettings: () => void;
  onFilters: () => void;
  account: string;
  onAccount: (id: string) => void;
}) {
  const { status, view, screen } = props;
  const s = status?.sync;
  const accounts = status?.accounts ?? [];
  const several = accounts.length > 1;
  const custom = (status?.folders ?? []).filter(
    (f) => (!f.special || !SPECIAL.has(f.special)) && (props.account === 'all' || (f.account ?? 'main') === props.account),
  );
  const count = (v: string) => (v === 'inbox' ? status?.counts.inbox : v === 'spam' ? status?.counts.spam : 0) || 0;
  const syncing = s?.state === 'syncing' || s?.state === 'connecting';
  const pct = s?.progress && s.progress.total ? Math.round((s.progress.done / s.progress.total) * 100) : null;
  return (
    <nav className="side">
      <div className="brand">
        <div className="brand-mark">
          <Logo />
        </div>
        <div className="brand-name">Inkwell</div>
      </div>
      {several && (
        <div className="accounts">
          {accounts.map((a) => (
            <button key={a.id} className={`account ${props.account === a.id ? 'on' : ''}`} onClick={() => props.onAccount(a.id)} title={a.address ?? a.id}>
              <span className="account-dot" style={avatarStyle({ name: '', addr: a.address ?? a.id })}>
                {(a.address ?? a.id)[0].toUpperCase()}
              </span>
              <span className="account-text">
                <b>{a.address?.split('@')[0] ?? a.id}</b>
                <small>
                  @{a.address?.split('@')[1] ?? 'not set up'}
                  {a.keepDays ? ` · ${a.keepDays} days` : ''}
                </small>
              </span>
              {a.unread > 0 && <span className="count">{a.unread.toLocaleString()}</span>}
              {(a.state === 'error' || a.state === 'no-account') && <span className="pulse err" />}
            </button>
          ))}
          <button className={`account ${props.account === 'all' ? 'on' : ''}`} onClick={() => props.onAccount('all')}>
            <span className="account-dot all">
              <Layers size={15} />
            </span>
            <span className="account-text">
              <b>All accounts</b>
              <small>Every inbox together</small>
            </span>
          </button>
        </div>
      )}
      <button className="compose-btn" onClick={props.onCompose}>
        <SquarePen size={18} /> Compose
      </button>
      {MAIN.map((m) => (
        <button
          key={m.view}
          className={`nav-item ${m.view === 'filters' ? (screen === 'filters' || (screen === 'mail' && view.startsWith('spam:')) ? 'active' : '') : screen === 'mail' && view === m.view ? 'active' : ''}`}
          onClick={() => (m.view === 'filters' ? props.onFilters() : props.onView(m.view))}
        >
          <m.icon size={19} />
          {m.name}
          {count(m.view) > 0 && <span className="count">{count(m.view).toLocaleString()}</span>}
        </button>
      ))}
      {props.drafts > 0 && (
        <button className="nav-item" onClick={props.onDrafts}>
          <FilePen size={19} /> Drafts <span className="count">{props.drafts}</span>
        </button>
      )}
      {!!status?.labels.length && <div className="nav-section">Labels</div>}
      {status?.labels.map((l) => (
        <button key={l.id} className={`nav-item ${screen === 'mail' && view === `label:${l.id}` ? 'active' : ''}`} onClick={() => props.onView(`label:${l.id}`)}>
          <span className="dot" style={{ background: l.color, margin: '0 5px' }} />
          {l.name}
        </button>
      ))}
      {custom.length > 0 && <div className="nav-section">Folders</div>}
      {custom.map((f) => (
        <button key={f.path} className={`nav-item ${screen === 'mail' && view === `folder:${f.path}` ? 'active' : ''}`} onClick={() => props.onView(`folder:${f.path}`)}>
          <Folder size={18} />
          {f.name}
        </button>
      ))}
      <div className="side-foot">
        <button className={`nav-item ${screen === 'settings' ? 'active' : ''}`} onClick={props.onSettings}>
          <Settings size={19} /> Settings
        </button>
        {s && (
          <div className="sync-card" style={{ marginTop: 8 }} onClick={props.onSettings}>
            <span className={`pulse ${syncing ? 'busy' : ''} ${s.state === 'error' || s.state === 'no-account' ? 'err' : ''}`} />
            <div style={{ minWidth: 0 }}>
              {s.state === 'no-account' ? (
                <b>No account set up</b>
              ) : s.state === 'error' ? (
                <b>Can't reach your mail</b>
              ) : pct != null ? (
                <>
                  <b>Downloading… {pct}%</b>
                  <div>
                    {s.progress!.done.toLocaleString()} of {s.progress!.total.toLocaleString()}
                  </div>
                </>
              ) : (
                <>
                  <b>Up to date</b>
                  <div>{status!.counts.total.toLocaleString()} messages{s.lastRound ? ` · ${relative(s.lastRound)}` : ''}</div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </nav>
  );
}
