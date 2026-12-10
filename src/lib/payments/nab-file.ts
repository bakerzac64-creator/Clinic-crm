/**
 * NAB's daily EFTPOS transaction file (EB165, "ASCII EFTPOS Settlement File"):
 * fixed-width lines, one D record per card transaction. Layout from NAB's
 * "NAB Connect and NAB Direct Link merchant reporting EB165/FX165" guide.
 *
 * Not yet checked against a real file: amounts are read as cents, dates as
 * CCYYMMDD (DDMMCCYY also accepted) and times as HHMMSS. Confirm with the
 * first real file before relying on it.
 */
import { createHash } from 'node:crypto';
import { zonedTimeToUtc } from '../fresha/parse-utils';
import { lastFour } from './csv';
import type { PaymentEvent } from './providers';

/** 1-based column, length, as in NAB's guide. */
const D = {
  postingDate: [2, 8], merchant: [20, 15], terminal: [35, 8], messageType: [43, 4], card: [47, 19],
  processCode: [66, 6], amount: [72, 12], time: [90, 6], date: [96, 8], rrn: [104, 12], cash: [156, 12],
} as const;

const field = (line: string, [col, len]: readonly [number, number]) => line.slice(col - 1, col - 1 + len).trim();

export function looksLikeNabFile(text: string): boolean {
  const lines = text.split(/\r?\n/).filter(Boolean);
  return lines.length > 0 && /^H/.test(lines[0]) && lines.some((l) => l.startsWith('D') && l.length >= 115 && /^\d{6}$/.test(field(l, D.processCode)));
}

function parseDate(s: string): { y: number; m: number; d: number } | null {
  if (!/^\d{8}$/.test(s)) return null;
  const ymd = { y: +s.slice(0, 4), m: +s.slice(4, 6), d: +s.slice(6, 8) };
  if (ymd.y >= 2000 && ymd.y < 2100 && ymd.m >= 1 && ymd.m <= 12 && ymd.d >= 1 && ymd.d <= 31) return ymd;
  const dmy = { y: +s.slice(4, 8), m: +s.slice(2, 4), d: +s.slice(0, 2) };
  if (dmy.y >= 2000 && dmy.y < 2100 && dmy.m >= 1 && dmy.m <= 12 && dmy.d >= 1 && dmy.d <= 31) return dmy;
  return null;
}

/** Card type from the account in the process code: credit (3) or savings/cheque (eftpos). */
function accountType(code: string): string | null {
  const acct = code.slice(2, 3) === '0' ? code.slice(4, 5) : code.slice(2, 3);
  return acct === '3' ? 'Credit card' : acct === '1' || acct === '2' ? 'eftpos' : null;
}

export interface ParsedNabFile {
  rows: PaymentEvent[];
  skipped: number;
  errors: { line: number; message: string }[];
  merchants: string[];
}

export function parseNabFile(text: string, tz: string): ParsedNabFile {
  const out: ParsedNabFile = { rows: [], skipped: 0, errors: [], merchants: [] };
  const seen = new Map<string, number>();
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.startsWith('D')) return;
    const n = i + 1;
    const msg = field(line, D.messageType);
    const code = field(line, D.processCode);
    // Reversals (04xx messages) and cash-out-only transactions aren't sales.
    if (/^04/.test(msg) || /^01/.test(code)) { out.skipped++; return; }
    const date = parseDate(field(line, D.date)) ?? parseDate(field(line, D.postingDate));
    const t = field(line, D.time);
    if (!date) { out.errors.push({ line: n, message: 'no transaction date' }); return; }
    const h = /^\d{6}$/.test(t) ? +t.slice(0, 2) : 0;
    const mi = /^\d{6}$/.test(t) ? +t.slice(2, 4) : 0;
    const paidAt = zonedTimeToUtc(date.y, date.m, date.d, h, mi, tz);
    const total = Number(field(line, D.amount) || '0');
    const cash = Number(field(line, D.cash) || '0');
    const cents = total - (Number.isFinite(cash) ? cash : 0); // cash out isn't takings
    if (!Number.isFinite(cents) || cents <= 0) { out.skipped++; return; }
    const refund = code.startsWith('20');
    const merchant = field(line, D.merchant);
    if (merchant && !out.merchants.includes(merchant)) out.merchants.push(merchant);
    const last4 = lastFour(field(line, D.card));
    const terminal = field(line, D.terminal) || null;
    let externalId = field(line, D.rrn);
    if (!externalId || /^0+$/.test(externalId)) {
      const key = [paidAt.toISOString(), cents, last4 ?? '', terminal ?? '', code].join('|');
      const k = (seen.get(key) ?? 0) + 1;
      seen.set(key, k);
      externalId = `fp:${createHash('sha256').update(`${key}|${k}`).digest('hex').slice(0, 32)}`;
    } else externalId = `rrn:${terminal ?? ''}:${externalId}`;
    out.rows.push({
      externalId, paidAt, amountCents: refund ? -cents : cents, kind: refund ? 'refund' : 'payment',
      cardType: accountType(code), cardLast4: last4, terminal,
    });
  });
  return out;
}
