import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, File, X, FileArchive, FileImage, FileSpreadsheet, FileText, Music, Video } from 'lucide-react';
import type { Address, Label } from '../api.ts';
import { avatarStyle, initials, marked } from '../util.ts';

export function Avatar({ who, size, checked, onClick }: { who: Address; size?: 'sm'; checked?: boolean; onClick?: (e: React.MouseEvent) => void }) {
  return (
    <div
      className={`avatar ${size ?? ''} ${checked ? 'check' : ''}`}
      style={checked ? undefined : avatarStyle(who)}
      onClick={onClick}
      role={onClick ? 'checkbox' : undefined}
      aria-checked={onClick ? !!checked : undefined}
    >
      {checked ? <Check size={20} strokeWidth={3} /> : initials(who)}
    </div>
  );
}

export function Marked({ text }: { text: string }) {
  return (
    <>
      {marked(text).map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
    </>
  );
}

export function LabelPill({ label }: { label: Label }) {
  return (
    <span className="pill">
      <span className="dot" style={{ background: label.color }} />
      {label.name}
    </span>
  );
}

export function FileIcon({ mime, size = 18 }: { mime: string; size?: number }) {
  if (mime.startsWith('image/')) return <FileImage size={size} />;
  if (mime.startsWith('video/')) return <Video size={size} />;
  if (mime.startsWith('audio/')) return <Music size={size} />;
  if (mime === 'application/pdf' || mime.startsWith('text/')) return <FileText size={size} />;
  if (/zip|compressed|tar|rar/.test(mime)) return <FileArchive size={size} />;
  if (/sheet|excel|csv/.test(mime)) return <FileSpreadsheet size={size} />;
  return <File size={size} />;
}

let sheetIds = 0;

/**
 * A panel that slides up from the bottom. It closes with the phone's Back button (it adds a history
 * entry of its own, so Back doesn't close what's underneath), a swipe down, the ✕, a tap outside, or Escape.
 */
export function Sheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const close = useRef(onClose);
  close.current = onClose;
  const panel = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState(0);
  const start = useRef<{ y: number; t: number } | null>(null);

  useEffect(() => {
    const id = ++sheetIds;
    history.pushState({ ...(history.state ?? {}), sheet: id }, '', location.href);
    const pop = () => (history.state as { sheet?: number } | null)?.sheet !== id && close.current();
    const k = (e: KeyboardEvent) => e.key === 'Escape' && dismiss();
    window.addEventListener('popstate', pop);
    window.addEventListener('keydown', k);
    return () => {
      window.removeEventListener('popstate', pop);
      window.removeEventListener('keydown', k);
      // Closed some other way (a menu item, say): take our history entry back off.
      if ((history.state as { sheet?: number } | null)?.sheet === id) history.back();
    };
  }, []);

  // Back undoes our history entry, and that closes the sheet (above).
  const dismiss = () => ((history.state as { sheet?: number } | null)?.sheet ? history.back() : close.current());

  const onTouchStart = (e: React.TouchEvent) => {
    // Only from the top: further down, a swipe scrolls the sheet.
    if ((panel.current?.scrollTop ?? 0) > 0) return (start.current = null);
    start.current = { y: e.touches[0].clientY, t: Date.now() };
  };
  const onTouchMove = (e: React.TouchEvent) => {
    if (!start.current) return;
    const dy = e.touches[0].clientY - start.current.y;
    if (dy > 0 && (panel.current?.scrollTop ?? 0) <= 0) setDrag(dy);
    else if (drag) setDrag(0);
  };
  const onTouchEnd = () => {
    if (!start.current) return;
    const fast = drag > 40 && drag / (Date.now() - start.current.t) > 0.5;
    start.current = null;
    if (drag > 110 || fast) dismiss();
    else setDrag(0);
  };

  return (
    <div className="scrim" onClick={dismiss}>
      <div
        ref={panel}
        className={`sheet ${drag ? 'dragging' : ''}`}
        style={drag ? { transform: `translateY(${drag}px)` } : undefined}
        onClick={(e) => e.stopPropagation()}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        role="dialog"
      >
        <div className="sheet-top">
          <div className="grabber" />
          <button className="icon-btn sheet-x" onClick={dismiss} aria-label="Close">
            <X size={20} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Logo({ size = 18 }: { size?: number }) {
  // An ink drop with a nib's slit.
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M12 2.5c3.6 4.3 6.5 7.9 6.5 11.6A6.5 6.5 0 0 1 12 20.6a6.5 6.5 0 0 1-6.5-6.5C5.5 10.4 8.4 6.8 12 2.5Z" fill="#fff" />
      <path d="M12 10.2v6.2" stroke="url(#lg)" strokeWidth="1.9" strokeLinecap="round" />
      <circle cx="12" cy="9.2" r="1.35" fill="url(#lg)" />
      <defs>
        <linearGradient id="lg" x1="8" y1="6" x2="16" y2="18" gradientUnits="userSpaceOnUse">
          <stop stopColor="#7d6bff" />
          <stop offset="1" stopColor="#ff7fb8" />
        </linearGradient>
      </defs>
    </svg>
  );
}

export function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button className={`switch ${on ? 'on' : ''}`} role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)} />;
}
