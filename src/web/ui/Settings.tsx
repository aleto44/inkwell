import { useEffect, useState } from 'react';
import {
  ArrowLeft, Bell, Filter, Mail, Menu, Monitor, Moon, Palette, Plus, ShieldCheck, Smartphone, Sun, Tag, Trash2, Info,
} from 'lucide-react';
import { api, post, setToken, type Rule, type Status } from '../api.ts';
import { Switch } from './bits.tsx';
import { relative } from '../util.ts';
import { pushState, enablePush, disablePush } from '../push.ts';

export type Theme = 'dark' | 'light' | 'system';

interface Device {
  id: number;
  name: string;
  createdAt: number;
  lastSeen: number | null;
  current: boolean;
}

const FIELD_NAMES: Record<Rule['field'], string> = { from: 'From', domain: 'Domain', subject: 'Subject has', text: 'Anywhere', to: 'To' };
const ACTION_NAMES: Record<Rule['action'], string> = { spam: 'Spam', notspam: 'Never spam', archive: 'Skip inbox', label: 'Label' };

export function Settings(props: {
  status: Status | null;
  theme: Theme;
  onTheme: (t: Theme) => void;
  onMenu: () => void;
  onBack: () => void;
  onChanged: () => void;
  toast: (t: string) => void;
}) {
  const s = props.status;
  const [rules, setRules] = useState<Rule[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [push, setPush] = useState<'on' | 'off' | 'unsupported' | 'denied'>('off');
  const [newRule, setNewRule] = useState<{ action: Rule['action']; field: Rule['field']; value: string; labelId: number | null }>({ action: 'spam', field: 'from', value: '', labelId: null });
  const [newLabel, setNewLabel] = useState('');
  const [err, setErr] = useState<string | null>(null);

  const loadRules = () => api<{ rules: Rule[] }>('/api/rules').then((r) => setRules(r.rules));
  useEffect(() => {
    loadRules();
    api<Device[]>('/api/clients').then(setDevices);
    pushState().then(setPush);
  }, []);

  const p = s?.sync.progress;
  const pct = p && p.total ? Math.round((p.done / p.total) * 100) : null;
  const labelName = (id: number | null) => s?.labels.find((l) => l.id === id)?.name ?? '?';

  return (
    <div className="pane">
      <div className="topbar">
        <div className="topbar-row settings-inner" style={{ width: '100%' }}>
          <button className="icon-btn menu-btn" onClick={props.onMenu} aria-label="Menu">
            <Menu size={22} />
          </button>
          <button className="icon-btn" onClick={props.onBack} aria-label="Back" style={{ display: 'none' }}>
            <ArrowLeft size={21} />
          </button>
          <div className="view-title">Settings</div>
        </div>
      </div>
      <div className="settings">
        <div className="settings-inner">
          <div className="card">
            <h3>
              <Mail size={19} /> Your mail
            </h3>
            {s?.sync.state === 'no-account' ? (
              <p className="hint">
                No account yet. On the server, run <code>inkwell-mail-login</code> and give it your address and an app password. Mail starts arriving here within a minute.
              </p>
            ) : (
              <>
                <div className="kv">
                  <span>Account</span>
                  <span>{s?.sync.address}</span>
                </div>
                <div className="kv">
                  <span>Status</span>
                  <span>
                    {s?.sync.state === 'error'
                      ? 'Not connected'
                      : pct != null
                        ? `Downloading ${pct}%`
                        : s?.sync.state === 'idle'
                          ? 'Up to date, listening for new mail'
                          : 'Syncing…'}
                  </span>
                </div>
                {s?.sync.error && <p className="error-text">{s.sync.error}</p>}
                {pct != null && (
                  <>
                    <div className="progress">
                      <div style={{ width: `${pct}%` }} />
                    </div>
                    <div className="hint">
                      {p!.done.toLocaleString()} of {p!.total.toLocaleString()} this round · {p!.folder}
                    </div>
                  </>
                )}
                <div className="kv">
                  <span>Messages here</span>
                  <span>{s?.counts.total.toLocaleString()}</span>
                </div>
                <div className="kv">
                  <span>Last checked</span>
                  <span>{s?.sync.lastRound ? relative(s.sync.lastRound) : '—'}</span>
                </div>
                <div className="kv">
                  <span>Folders</span>
                  <span>{s?.folders.map((f) => `${f.name} ${f.local.toLocaleString()}`).join(' · ')}</span>
                </div>
              </>
            )}
            <div className="row-btns" style={{ marginTop: 12 }}>
              <button className="btn" onClick={() => post('/api/sync').then(() => props.toast('Checking for new mail'))}>
                Check now
              </button>
            </div>
          </div>

          <div className="card">
            <h3>
              <Bell size={19} /> Notifications
            </h3>
            <p className="hint">New mail in your inbox (not spam, not skipped by a rule) shows on this device.</p>
            <div className="kv" style={{ alignItems: 'center' }}>
              <span>
                {push === 'unsupported'
                  ? 'This browser can’t do notifications. On iPhone, add Inkwell to the home screen first.'
                  : push === 'denied'
                    ? 'Blocked in the browser’s site settings.'
                    : 'Notify me on this device'}
              </span>
              <Switch
                on={push === 'on'}
                label="Notifications"
                onChange={async (v) => {
                  try {
                    if (v) await enablePush();
                    else await disablePush();
                    setPush(await pushState());
                  } catch (e) {
                    props.toast((e as Error).message);
                  }
                }}
              />
            </div>
          </div>

          <div className="card">
            <h3>
              <Palette size={19} /> Appearance
            </h3>
            <div className="seg" style={{ marginTop: 8 }}>
              {(
                [
                  ['dark', Moon, 'Dark'],
                  ['light', Sun, 'Light'],
                  ['system', Monitor, 'System'],
                ] as const
              ).map(([t, Icon, name]) => (
                <button key={t} className={props.theme === t ? 'on' : ''} onClick={() => props.onTheme(t)}>
                  <Icon size={15} /> {name}
                </button>
              ))}
            </div>
          </div>

          <div className="card">
            <h3>
              <ShieldCheck size={19} /> Spam filter
            </h3>
            <p className="hint">
              Your rules come first, then your provider's spam folder, then a filter that learns from what you mark as spam or not spam.
              {s?.spamFilter.ready
                ? ` It has learned from ${s.spamFilter.spam.toLocaleString()} spam and ${s.spamFilter.ham.toLocaleString()} good messages.`
                : ' It starts filtering once it has seen enough of both kinds; the first full download teaches it.'}
            </p>
          </div>

          <div className="card">
            <h3>
              <Filter size={19} /> Rules
            </h3>
            <p className="hint">They apply to mail already here and to everything that arrives.</p>
            {rules.map((r) => (
              <div className="rule" key={r.id}>
                <span className={`tag-action ${r.action}`}>{r.action === 'label' ? labelName(r.labelId) : ACTION_NAMES[r.action]}</span>
                <div className="what">
                  <small>{FIELD_NAMES[r.field]}</small>
                  <b>{r.value}</b>
                </div>
                <span style={{ color: 'var(--text-3)', fontSize: 12 }}>{r.matches.toLocaleString()}</span>
                <button
                  className="icon-btn"
                  aria-label="Delete rule"
                  onClick={() => api(`/api/rules/${r.id}`, { method: 'DELETE' }).then(() => (loadRules(), props.onChanged()))}
                >
                  <Trash2 size={17} />
                </button>
              </div>
            ))}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 14 }}>
              <select className="input" value={newRule.action} onChange={(e) => setNewRule({ ...newRule, action: e.target.value as Rule['action'] })}>
                <option value="spam">Send to spam</option>
                <option value="notspam">Never spam</option>
                <option value="archive">Skip the inbox</option>
                <option value="label">Add a label</option>
              </select>
              <select className="input" value={newRule.field} onChange={(e) => setNewRule({ ...newRule, field: e.target.value as Rule['field'] })}>
                <option value="from">when from (address)</option>
                <option value="domain">when from (domain)</option>
                <option value="subject">when subject has</option>
                <option value="to">when sent to</option>
                <option value="text">when it says</option>
              </select>
              {newRule.action === 'label' && (
                <select className="input" style={{ gridColumn: 'span 2' }} value={newRule.labelId ?? ''} onChange={(e) => setNewRule({ ...newRule, labelId: Number(e.target.value) || null })}>
                  <option value="">Pick a label</option>
                  {s?.labels.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              )}
              <input
                className="input"
                style={{ gridColumn: 'span 2' }}
                placeholder={newRule.field === 'domain' ? 'example.com' : newRule.field === 'from' ? 'someone@example.com' : 'words'}
                value={newRule.value}
                onChange={(e) => setNewRule({ ...newRule, value: e.target.value })}
              />
            </div>
            {err && <p className="error-text">{err}</p>}
            <div className="row-btns" style={{ marginTop: 10 }}>
              <button
                className="btn primary"
                disabled={!newRule.value.trim()}
                onClick={() =>
                  post('/api/rules', newRule)
                    .then(() => {
                      setErr(null);
                      setNewRule({ ...newRule, value: '' });
                      loadRules();
                      props.onChanged();
                    })
                    .catch((e) => setErr(e.message))
                }
              >
                <Plus size={17} /> Add rule
              </button>
            </div>
          </div>

          <div className="card">
            <h3>
              <Tag size={19} /> Labels
            </h3>
            <p className="hint">Only in Inkwell; your provider doesn't see them.</p>
            {s?.labels.map((l) => (
              <div className="rule" key={l.id}>
                <span className="dot" style={{ background: l.color }} />
                <div className="what">
                  <b>{l.name}</b>
                </div>
                <button
                  className="icon-btn"
                  aria-label={`Delete ${l.name}`}
                  onClick={() => confirm(`Delete the label "${l.name}"? Messages keep everything else.`) && api(`/api/labels/${l.id}`, { method: 'DELETE' }).then(props.onChanged)}
                >
                  <Trash2 size={17} />
                </button>
              </div>
            ))}
            <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <input className="input" style={{ flex: 1 }} placeholder="New label" value={newLabel} onChange={(e) => setNewLabel(e.target.value)} />
              <button
                className="btn"
                disabled={!newLabel.trim()}
                onClick={() => post('/api/labels', { name: newLabel }).then(() => (setNewLabel(''), props.onChanged())).catch((e) => props.toast(e.message))}
              >
                <Plus size={17} />
              </button>
            </div>
          </div>

          <div className="card">
            <h3>
              <Smartphone size={19} /> Devices
            </h3>
            <p className="hint">
              To add one, run <code>inkwell pairing-code</code> on the server and enter the code on the new device.
            </p>
            {devices.map((d) => (
              <div className="rule" key={d.id}>
                <div className="what">
                  <b>
                    {d.name}
                    {d.current ? ' (this one)' : ''}
                  </b>
                  <small>{d.lastSeen ? `Last used ${relative(d.lastSeen)}` : 'Never used'}</small>
                </div>
                <button
                  className="btn danger"
                  onClick={() => {
                    if (!confirm(d.current ? 'Sign this device out?' : `Remove ${d.name}? It will need a new pairing code.`)) return;
                    api(`/api/clients/${d.id}`, { method: 'DELETE' }).then(() => {
                      if (d.current) {
                        setToken(null);
                        location.reload();
                      } else setDevices(devices.filter((x) => x.id !== d.id));
                    });
                  }}
                >
                  {d.current ? 'Sign out' : 'Remove'}
                </button>
              </div>
            ))}
          </div>

          <div className="card">
            <h3>
              <Info size={19} /> About
            </h3>
            <p className="hint" style={{ marginBottom: 0 }}>
              Inkwell keeps a searchable copy of your mailbox on your own server. Deleting, archiving, labels and spam marks stay here; your provider keeps every
              message. Read and star marks go both ways.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
