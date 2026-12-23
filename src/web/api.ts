// Talking to the server. The device token is kept in localStorage (pairing gives it once).

import { opensInTab } from '../shared/attachments.ts';

export interface Address {
  name: string;
  addr: string;
}

export interface Item {
  id: number;
  key: string;
  thread: string;
  date: number;
  from: Address;
  to: Address[];
  subject: string;
  snippet: string;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  attachments: number;
  folder: string;
  account: string;
  spam: boolean;
  deleted: boolean;
  archived: boolean;
  labels: number[];
  hit?: { subject: string; body: string };
}

export interface AuthCheck {
  result: string;
  domain: string | null;
}

/** Who really sent a message (src/server/sender.ts). */
export interface SenderReport {
  from: Address;
  domain: string;
  nameAddr: string | null;
  replyTo: string | null;
  returnPath: string | null;
  sender: string | null;
  to: Address[];
  cc: Address[];
  deliveredTo: string | null;
  auth: { by: string; spf: AuthCheck | null; dkim: AuthCheck[]; dmarc: (AuthCheck & { policy: string | null }) | null } | null;
  server: { host: string | null; ip: string | null } | null;
  messageId: string | null;
  history: { fromAddr: number; firstFromAddr: number | null; fromDomain: number; youWrote: number };
  redFlags: { id: string; label: string; weight: number }[];
  filter: number | null;
  notes: { level: 'good' | 'info' | 'warn' | 'bad'; text: string }[];
}

export interface Full extends Item {
  cc: Address[];
  replyTo: string | null;
  messageId: string | null;
  refs: string | null;
  text: string;
  hasHtml: boolean;
  files: { index: number; filename: string; mimeType: string; size: number }[];
  unsubscribe: string | null;
  imagesAllowed: boolean;
  remoteImages: number;
  conversation: Item[];
}

export interface Label {
  id: number;
  name: string;
  color: string;
}

export interface Folder {
  path: string;
  account: string;
  name: string;
  special: string | null;
  server: number;
  local: number;
  lastSync: number | null;
}

export interface AccountInfo {
  id: string;
  address: string | null;
  name: string;
  state: 'no-account' | 'connecting' | 'syncing' | 'idle' | 'error';
  error: string | null;
  lastRound: number | null;
  progress: { done: number; total: number; folder: string | null } | null;
  keepDays: number | null;
  notify: boolean;
  folders: 'all' | 'standard';
  unread: number;
}

export interface Status {
  accounts: AccountInfo[];
  sync: {
    state: 'no-account' | 'connecting' | 'syncing' | 'idle' | 'error';
    address: string | null;
    error: string | null;
    lastRound: number | null;
    progress: { done: number; total: number; folder: string | null } | null;
  };
  name: string;
  firstDownloadDone: boolean;
  counts: { inbox: number; spam: number; total: number };
  folders: Folder[];
  labels: Label[];
  spamFilter: { spam: number; ham: number; ready: boolean };
}

export interface Rule {
  id: number;
  action: 'spam' | 'notspam' | 'archive' | 'label';
  field: 'from' | 'domain' | 'subject' | 'text' | 'to';
  value: string;
  labelId: number | null;
  matches: number;
}

export type Action = 'read' | 'unread' | 'star' | 'unstar' | 'archive' | 'unarchive' | 'delete' | 'restore' | 'spam' | 'notspam' | 'label' | 'unlabel';

const TOKEN = 'inkwell.token';
export const token = () => localStorage.getItem(TOKEN);
export const setToken = (t: string | null) => (t ? localStorage.setItem(TOKEN, t) : localStorage.removeItem(TOKEN));

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let onSignedOut: () => void = () => {};
export const whenSignedOut = (fn: () => void) => (onSignedOut = fn);

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const t = token();
  if (t) headers.set('Authorization', `Bearer ${t}`);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await fetch(path, { ...init, headers });
  if (res.status === 401 && !path.startsWith('/api/pair')) {
    setToken(null);
    onSignedOut();
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, (body as { error?: string }).error ?? `${res.status} ${res.statusText}`);
  }
  if (res.status === 204) return undefined as T;
  const type = res.headers.get('content-type') ?? '';
  return (type.includes('json') ? await res.json() : await res.text()) as T;
}

export const post = <T>(path: string, body?: unknown) => api<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

export interface Page {
  items: Item[];
  cursor: string | null;
  ms?: number;
  total?: number;
  error?: string;
}

export function listMessages(view: string, q: string, cursor?: string | null, account = 'all'): Promise<Page> {
  const p = new URLSearchParams({ view, account });
  if (q) p.set('q', q);
  if (cursor) p.set('cursor', cursor);
  return api<Page>(`/api/messages?${p}`);
}

export const getMessage = (id: number) => api<Full>(`/api/messages/${id}`);
export const getSender = (id: number) => api<SenderReport>(`/api/messages/${id}/sender`);
export const getHtml = (id: number, images: boolean) => api<string>(`/api/messages/${id}/html${images ? '?images=1' : ''}`);
export const doAction = (ids: number[], action: Action, label?: number) => post<{ changed: number; items: Item[] }>('/api/actions', { ids, action, label });
export const getStatus = (account = 'all') => api<Status>(`/api/status?account=${encodeURIComponent(account)}`);

/** Downloads an attachment with the token, then opens it in a tab if that's safe, or saves it. */
export async function openAttachment(id: number, index: number, filename: string, mime: string): Promise<void> {
  const opens = opensInTab(mime);
  const res = await fetch(`/api/messages/${id}/attachments/${index}${opens ? '?inline=1' : ''}`, {
    headers: { Authorization: `Bearer ${token()}` },
  });
  if (!res.ok) throw new Error('Could not download it.');
  // A tab shows it as the type checked above, whatever the answer says it is.
  const blob = opens ? new Blob([await res.arrayBuffer()], { type: mime }) : await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  if (opens) a.target = '_blank';
  else a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
