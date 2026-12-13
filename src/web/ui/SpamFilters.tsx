import { useEffect, useState } from 'react';
import { ChevronRight, Flag, Menu, Plus, ShieldAlert, ShieldCheck, Sparkles, Trash2, User, Inbox } from 'lucide-react';
import { api, post, type Rule, type Status } from '../api.ts';

interface Summary {
  reasons: Record<'spam:you' | 'spam:rules' | 'spam:provider' | 'spam:redflags' | 'spam:filter' | 'spam:rescued', number>;
  rules: (Rule & { count: number })[];
  filter: { spam: number; ham: number; ready: boolean; threshold: number };
}

const FIELD: Record<Rule['field'], string> = { from: 'From', domain: 'From anyone at', subject: 'Subject has', text: 'Says', to: 'Sent to' };

/**
 * Spam filters: what's hidden as spam and why, so you can check nothing important is caught.
 * Each count opens the messages behind it; "Not spam" there brings one back (and teaches the filter).
 */
export function SpamFilters(props: { status: Status | null; onMenu: () => void; onOpenView: (view: string, title: string) => void; onChanged: () => void; toast: (t: string) => void }) {
  const [sum, setSum] = useState<Summary | null>(null);
  const [rule, setRule] = useState<{ action: 'spam' | 'notspam'; field: Rule['field']; value: string }>({ action: 'spam', field: 'from', value: '' });
  const [err, setErr] = useState<string | null>(null);

  const load = () => api<Summary>('/api/spam/summary').then(setSum).catch((e) => setErr(e.message));
  useEffect(() => {
    load();
  }, []);

  const hidden = sum ? sum.reasons['spam:you'] + sum.reasons['spam:rules'] + sum.reasons['spam:provider'] + sum.reasons['spam:redflags'] + sum.reasons['spam:filter'] : 0;
  const spamRules = sum?.rules.filter((r) => r.action === 'spam' || r.action === 'notspam') ?? [];
  const other = sum?.rules.filter((r) => r.action === 'archive' || r.action === 'label') ?? [];
  const labelName = (id: number | null) => props.status?.labels.find((l) => l.id === id)?.name ?? 'a label';

  const Reason = (p: { view: keyof Summary['reasons']; icon: typeof User; title: string; text: string; tone?: 'good' }) => (
    <button className="reason" onClick={() => props.onOpenView(p.view, p.title)} disabled={!sum?.reasons[p.view]}>
      <span className={`reason-icon ${p.tone ?? ''}`}>
        <p.icon size={19} />
      </span>
      <span className="reason-text">
        <b>{p.title}</b>
        <small>{p.text}</small>
      </span>
      <span className="reason-count">{sum ? sum.reasons[p.view].toLocaleString() : '…'}</span>
      <ChevronRight size={18} className="reason-chev" />
    </button>
  );

  return (
    <div className="pane">
      <div className="topbar">
        <div className="topbar-row settings-inner" style={{ width: '100%' }}>
          <button className="icon-btn menu-btn" onClick={props.onMenu} aria-label="Menu">
            <Menu size={22} />
          </button>
          <div>
            <div className="view-title">Spam filters</div>
            <div className="view-sub">{sum ? `${hidden.toLocaleString()} messages hidden as spam` : ' '}</div>
          </div>
        </div>
      </div>
      <div className="settings">
        <div className="settings-inner">
          <p className="hint" style={{ margin: '0 4px 14px' }}>
            Everything here is hidden from your inbox and searches, never deleted. Tap a line to see the messages; "Not spam" on one brings it back and teaches
            the filter.
          </p>
          {err && <p className="error-text">{err}</p>}

          <div className="card" style={{ padding: 8 }}>
            <Reason view="spam:provider" icon={ShieldAlert} title="Yahoo's spam folder" text="Mail Yahoo put in Bulk. Yahoo deletes these after a while." />
            <Reason view="spam:rules" icon={ShieldCheck} title="Your rules" text="Senders, domains and words you said are spam (below)." />
            <Reason
              view="spam:redflags"
              icon={Flag}
              title="Red flags"
              text="Tell-tale signs of scams: look-alike letters (Pαypal), digits for letters (CL0UD), random junk on the end of names and subjects, padding to fool filters. Open a message and tap the sender to see which."
            />
            <Reason
              view="spam:filter"
              icon={Sparkles}
              title="The learning filter"
              text={
                sum?.filter.ready
                  ? `Inbox mail it's at least ${Math.round(sum.filter.threshold * 100)}% sure is spam. Learned from ${sum.filter.spam.toLocaleString()} spam and ${sum.filter.ham.toLocaleString()} good messages.`
                  : 'Not filtering yet: it needs to see more spam first.'
              }
            />
            <Reason view="spam:you" icon={User} title="Marked by you" text="Messages you marked as spam yourself." />
            <Reason view="spam:rescued" icon={Inbox} tone="good" title="Rescued from Yahoo's spam" text="Yahoo called these spam; you or a never-spam rule said otherwise. They're in your inbox." />
          </div>

          <div className="card">
            <h3>
              <ShieldCheck size={19} /> Your spam rules
            </h3>
            <p className="hint">Rules beat Yahoo and the filter. The number is what each one is hiding now (or, for never-spam rules, keeping out of Spam).</p>
            {!spamRules.length && <p className="hint">No rules yet. On any message: ⋯ &gt; Always spam from this sender.</p>}
            {spamRules.map((r) => (
              <div className="rule" key={r.id}>
                <span className={`tag-action ${r.action}`}>{r.action === 'spam' ? 'Spam' : 'Never spam'}</span>
                <button
                  className="what"
                  style={{ textAlign: 'left' }}
                  onClick={() => props.onOpenView(`spam:rule:${r.id}`, `${r.action === 'spam' ? 'Hidden by' : 'Kept by'}: ${r.value}`)}
                >
                  <small>{FIELD[r.field]}</small>
                  <b>{r.value}</b>
                </button>
                <button className="link-btn" onClick={() => props.onOpenView(`spam:rule:${r.id}`, `${r.action === 'spam' ? 'Hidden by' : 'Kept by'}: ${r.value}`)}>
                  {r.count.toLocaleString()}
                </button>
                <button
                  className="icon-btn"
                  aria-label="Delete rule"
                  onClick={() =>
                    confirm(`Delete the rule "${r.value}"?${r.action === 'spam' && r.count ? ` The ${r.count} messages it hides come back (unless something else calls them spam).` : ''}`) &&
                    api(`/api/rules/${r.id}`, { method: 'DELETE' }).then(() => (load(), props.onChanged()))
                  }
                >
                  <Trash2 size={17} />
                </button>
              </div>
            ))}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 14 }}>
              <select className="input" value={rule.action} onChange={(e) => setRule({ ...rule, action: e.target.value as 'spam' | 'notspam' })}>
                <option value="spam">Always spam</option>
                <option value="notspam">Never spam</option>
              </select>
              <select className="input" value={rule.field} onChange={(e) => setRule({ ...rule, field: e.target.value as Rule['field'] })}>
                <option value="from">from (address)</option>
                <option value="domain">from (domain)</option>
                <option value="subject">subject has</option>
                <option value="to">sent to</option>
                <option value="text">when it says</option>
              </select>
              <input
                className="input"
                style={{ gridColumn: 'span 2' }}
                placeholder={rule.field === 'domain' ? 'example.com' : rule.field === 'from' ? 'someone@example.com' : 'words'}
                value={rule.value}
                onChange={(e) => setRule({ ...rule, value: e.target.value })}
              />
            </div>
            <div className="row-btns" style={{ marginTop: 10 }}>
              <button
                className="btn primary"
                disabled={!rule.value.trim()}
                onClick={() =>
                  post('/api/rules', rule)
                    .then(() => {
                      setRule({ ...rule, value: '' });
                      load();
                      props.onChanged();
                      props.toast('Rule added');
                    })
                    .catch((e) => props.toast(e.message))
                }
              >
                <Plus size={17} /> Add rule
              </button>
            </div>
          </div>

          {other.length > 0 && (
            <div className="card">
              <h3>Other rules</h3>
              <p className="hint">These don't hide anything as spam; they skip the inbox or add a label.</p>
              {other.map((r) => (
                <div className="rule" key={r.id}>
                  <span className={`tag-action ${r.action}`}>{r.action === 'archive' ? 'Skip inbox' : labelName(r.labelId)}</span>
                  <div className="what">
                    <small>{FIELD[r.field]}</small>
                    <b>{r.value}</b>
                  </div>
                  <span style={{ color: 'var(--text-3)', fontSize: 12 }}>{r.count.toLocaleString()}</span>
                  <button className="icon-btn" aria-label="Delete rule" onClick={() => api(`/api/rules/${r.id}`, { method: 'DELETE' }).then(() => (load(), props.onChanged()))}>
                    <Trash2 size={17} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
