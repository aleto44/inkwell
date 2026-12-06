import { useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { post, setToken } from '../api.ts';
import { Logo } from './bits.tsx';

const LEN = 8;

function deviceName(): string {
  const ua = navigator.userAgent;
  const m = ua.match(/Android [\d.]+; ([^;)]+)/) ?? ua.match(/(iPhone|iPad|Macintosh|Windows NT|Linux)/);
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `${m ? m[1].replace('Windows NT', 'Windows').replace('Macintosh', 'Mac') : 'Device'} · ${browser}`;
}

export function Pair({ onPaired }: { onPaired: () => void }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [focus, setFocus] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const submit = async (c: string) => {
    setBusy(true);
    setErr(null);
    try {
      const { token } = await post<{ token: string }>('/api/pair', { code: c, name: deviceName() });
      setToken(token);
      onPaired();
    } catch (e) {
      setErr((e as Error).message);
      setCode('');
      input.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pair">
      <div className="aurora" />
      <div className="pair-card">
        <div className="pair-logo">
          <Logo size={44} />
        </div>
        <h1>Inkwell</h1>
        <p className="tagline">Your mail, on your own server. Fast.</p>
        <div className="code-boxes" onClick={() => input.current?.focus()}>
          {Array.from({ length: LEN }, (_, i) => (
            <div key={i} className={`code-box ${code[i] ? 'filled' : ''} ${focus && i === Math.min(code.length, LEN - 1) ? 'cur' : ''}`}>
              {code[i] ?? ''}
            </div>
          ))}
          <input
            ref={input}
            className="code-input"
            value={code}
            autoFocus
            autoCapitalize="characters"
            autoComplete="one-time-code"
            spellCheck={false}
            onFocus={() => setFocus(true)}
            onBlur={() => setFocus(false)}
            onChange={(e) => {
              const v = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, LEN);
              setCode(v);
              if (v.length === LEN) submit(v);
            }}
            aria-label="Pairing code"
          />
        </div>
        {busy && <Loader2 className="spin" size={20} />}
        {err && <p className="error-text">{err}</p>}
        <p className="pair-help">
          Enter a pairing code to connect this device.
          <br />
          Make one on the server: <code>inkwell pairing-code</code>
        </p>
      </div>
    </div>
  );
}
