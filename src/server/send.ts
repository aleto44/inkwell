// Sending, through the provider's SMTP server with the same app password. The provider files the
// copy in its Sent folder (Yahoo, Gmail and Outlook all do), and the next sync brings it here.

import nodemailer from 'nodemailer';
import type { Account } from './sync.ts';

export interface Outgoing {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  inReplyTo?: string | null;
  references?: string | null;
  attachments: { filename: string; contentType: string; content: Buffer }[];
}

export type Sender = (acct: Account, msg: Outgoing) => Promise<{ messageId: string }>;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The HTML part: the plain text, with links, paragraphs and quoted replies kept. */
export function textToHtml(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let quote = 0;
  for (const line of lines) {
    const depth = line.match(/^(>\s?)+/)?.[0].replace(/\s/g, '').length ?? 0;
    while (quote < depth) (out.push('<blockquote style="margin:0 0 0 .6em;padding-left:.8em;border-left:3px solid #ccc;color:#555">'), quote++);
    while (quote > depth) (out.push('</blockquote>'), quote--);
    const body = esc(line.replace(/^(>\s?)+/, '')).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');
    out.push(body + '<br>');
  }
  while (quote-- > 0) out.push('</blockquote>');
  return `<div style="font-family:-apple-system,system-ui,'Segoe UI',Roboto,sans-serif;font-size:15px;line-height:1.5">${out.join('\n')}</div>`;
}

export const smtpSend: Sender = async (acct, msg) => {
  const transport = nodemailer.createTransport({
    host: acct.smtpHost,
    port: 465,
    secure: true,
    auth: { user: acct.address, pass: acct.password },
  });
  const info = await transport.sendMail({
    from: { name: acct.name, address: acct.address },
    to: msg.to,
    cc: msg.cc.length ? msg.cc : undefined,
    bcc: msg.bcc.length ? msg.bcc : undefined,
    subject: msg.subject,
    text: msg.text,
    html: textToHtml(msg.text),
    inReplyTo: msg.inReplyTo ? `<${msg.inReplyTo}>` : undefined,
    references: msg.references ? msg.references.split(/\s+/).filter(Boolean).map((r) => `<${r}>`).join(' ') : undefined,
    attachments: msg.attachments,
  });
  transport.close();
  return { messageId: info.messageId };
};
