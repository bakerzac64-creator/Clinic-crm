/**
 * Payment exports (bank merchant portals, Tyro, Square, Zeller, Fresha) → PaymentEvents.
 *
 * Declined, voided and reversed transactions and card checks are skipped.
 * Refunds become negative amounts. A full card number, if an export ever has
 * one, is cut to its last 4 digits before anything else sees it.
 */
import { createHash } from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { parseLocalDateTime, parseMoneyCents } from '../fresha/parse-utils';
import { detectColumns, findHeaderRow, missingRequired, type ColumnMap, type PaymentField } from './columns';
import type { PaymentEvent } from './providers';

export interface ParsedPaymentRow extends PaymentEvent {
  line: number;
  clientName: string | null;
}

export interface ParsedPayments {
  headers: string[];
  columns: ColumnMap;
  missing: string[];
  rows: ParsedPaymentRow[];
  /** Declined, voided, reversed, card checks, zero amounts. */
  skipped: number;
  errors: { line: number; message: string }[];
}

const SKIP_STATUS = /declin|fail|cancel|void|revers|timed?\s*out|error|not\s+approved|reject|incomplete|abandon/i;
const SKIP_TYPE = /pre.?auth|verif|balance|enquiry|settle|cash\s*out\s*only|logon|test/i;
const REFUND = /refund|return/i;

/** Last 4 digits from a masked card ("4564 XXXX XXXX 1234", "...1234", "1234"). Never more. */
export function lastFour(s: string): string | null {
  const digits = s.replace(/\D/g, '');
  if (digits.length < 4) return null;
  // Masked numbers end in their last 4; a stray full number is cut the same way.
  const tail = s.replace(/\s+$/, '').match(/(\d{4})\D*$/);
  return tail ? tail[1] : digits.slice(-4);
}

export function cleanCardType(s: string): string | null {
  const t = s.trim();
  if (!t) return null;
  const k = t.toLowerCase();
  if (/visa/.test(k)) return 'Visa';
  if (/master|mc\b/.test(k)) return 'Mastercard';
  if (/amex|american/.test(k)) return 'Amex';
  if (/eftpos|debit|cheque|savings/.test(k)) return 'eftpos';
  if (/union/.test(k)) return 'UnionPay';
  if (/jcb/.test(k)) return 'JCB';
  if (/diners/.test(k)) return 'Diners';
  if (/cash/.test(k)) return 'Cash';
  // Don't keep anything that looks like a number.
  return /\d{4}/.test(t) ? null : t.slice(0, 40);
}

export function parsePaymentsCsv(text: string, tz: string, override?: ColumnMap): ParsedPayments {
  const records: string[][] = parse(text, { bom: true, relax_column_count: true, skip_empty_lines: true, trim: true });
  const headerIdx = findHeaderRow(records);
  if (headerIdx < 0) return { headers: [], columns: {}, missing: ['Date', 'Amount'], rows: [], skipped: 0, errors: [] };
  const headers = records[headerIdx];
  const columns: ColumnMap = override && Object.keys(override).length ? override : detectColumns(headers);
  const missing = missingRequired(columns);
  const out: ParsedPayments = { headers, columns, missing, rows: [], skipped: 0, errors: [] };
  if (missing.length) return out;

  const get = (row: string[], f: PaymentField) => {
    const i = columns[f];
    return i === undefined ? '' : (row[i] ?? '').trim();
  };
  const seen = new Map<string, number>();

  records.slice(headerIdx + 1).forEach((row, n) => {
    const line = headerIdx + n + 2;
    if (row.every((c) => c === '')) return;
    const status = get(row, 'status');
    const type = get(row, 'type');
    if ((status && SKIP_STATUS.test(status)) || (type && SKIP_TYPE.test(type)) || (type && SKIP_STATUS.test(type))) { out.skipped++; return; }
    // Totals rows at the bottom of a report.
    if (/^(total|grand total|subtotal)/i.test(row.find((c) => c !== '') ?? '')) { out.skipped++; return; }

    const dateCell = columns.datetime !== undefined ? get(row, 'datetime') : get(row, 'date');
    const paidAt = parseLocalDateTime(dateCell, columns.datetime !== undefined ? null : get(row, 'time') || null, tz);
    if (!paidAt) { out.errors.push({ line, message: `couldn’t read the date “${dateCell.slice(0, 30)}”` }); return; }
    let amount = parseMoneyCents(get(row, 'amount'));
    if (amount === null) { out.errors.push({ line, message: 'no amount' }); return; }
    if (amount === 0) { out.skipped++; return; }
    const refund = amount < 0 || REFUND.test(type) || (status !== '' && REFUND.test(status));
    amount = refund ? -Math.abs(amount) : amount;

    const cardType = cleanCardType(get(row, 'cardType'));
    const cardLast4 = columns.card !== undefined ? lastFour(get(row, 'card')) : null;
    const terminal = get(row, 'terminal').slice(0, 60) || null;
    const clientName = get(row, 'client').slice(0, 120) || null;

    let externalId = get(row, 'ref').slice(0, 120);
    if (!externalId) {
      // No reference: fingerprint it, so re-uploading an overlapping export doesn't double up.
      const key = [paidAt.toISOString(), amount, cardLast4 ?? '', cardType ?? '', terminal ?? ''].join('|');
      const nth = (seen.get(key) ?? 0) + 1;
      seen.set(key, nth);
      externalId = `fp:${createHash('sha256').update(`${key}|${nth}`).digest('hex').slice(0, 32)}`;
    }
    out.rows.push({ line, externalId, paidAt, amountCents: amount, kind: refund ? 'refund' : 'payment', cardType, cardLast4, terminal, clientName });
  });
  return out;
}
