/**
 * Builds a raw MIME email (text + HTML alternative) for SES SendEmail Raw.
 * Raw lets us set List-Unsubscribe headers ourselves (RFC 2369 / 8058).
 */
import { randomBytes } from 'node:crypto';

export interface Address { name?: string | null; email: string }

export interface RawEmail {
  from: Address;
  to: string;
  replyTo?: string | null;
  subject: string;
  text: string;
  html: string;
  headers?: Record<string, string>;
}

const NEEDS_ENCODING = /[^\x20-\x7E]/;

/** RFC 2047 encoded-word for non-ASCII header text. */
export function encodeHeader(v: string): string {
  const clean = v.replace(/[\r\n]+/g, ' ').trim();
  if (!NEEDS_ENCODING.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

/** Header-safe email address: no spaces, angle brackets or line breaks. */
export function isPlainAddress(e: string): boolean {
  return /^[^\s<>()",;:@\\]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(e) && e.length <= 254;
}

export function formatAddress(a: Address): string {
  if (!isPlainAddress(a.email)) throw new Error('bad email address');
  const name = a.name?.replace(/[\r\n"\\]+/g, ' ').trim();
  if (!name) return a.email;
  return NEEDS_ENCODING.test(name) ? `${encodeHeader(name)} <${a.email}>` : `"${name}" <${a.email}>`;
}

function b64Lines(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

export function buildRawEmail(m: RawEmail, boundary = `tw-${randomBytes(12).toString('hex')}`): string {
  const headers: string[] = [
    `From: ${formatAddress(m.from)}`,
    `To: ${formatAddress({ email: m.to })}`,
  ];
  if (m.replyTo) headers.push(`Reply-To: ${formatAddress({ email: m.replyTo })}`);
  headers.push(`Subject: ${encodeHeader(m.subject)}`, 'MIME-Version: 1.0');
  for (const [k, v] of Object.entries(m.headers ?? {})) {
    if (!/^[A-Za-z0-9-]+$/.test(k)) continue;
    headers.push(`${k}: ${v.replace(/[\r\n]+/g, ' ')}`);
  }
  headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  return [
    ...headers, '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64Lines(m.text),
    `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64Lines(m.html),
    `--${boundary}--`, '',
  ].join('\r\n');
}
