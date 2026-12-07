import { Archive, FilePen, Folder, Inbox, Mails, Send, Settings, ShieldAlert, ShieldCheck, SquarePen, Star, Trash2 } from 'lucide-react';
import type { Status } from '../api.ts';
import { Logo } from './bits.tsx';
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
}) {
  const { status, view, screen } = props;
  const s = status?.sync;
  const custom = (status?.folders ?? []).filter((f) => !f.special || !SPECIAL.has(f.special));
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
