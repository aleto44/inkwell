import { useEffect, type ReactNode } from 'react';
import { Check, File, FileArchive, FileImage, FileSpreadsheet, FileText, Music, Video } from 'lucide-react';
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

export function Sheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="scrim" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()} role="dialog">
        <div className="grabber" />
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
