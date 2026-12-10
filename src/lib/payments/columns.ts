/**
 * Column detection for payment exports. Pure and browser-safe: the upload form
 * runs the same detection on the file's header row, so staff can see and fix
 * the guesses before anything is imported.
 *
 * Banks and providers name their columns differently (and change them), so
 * columns are matched by alias, like the Fresha importer does.
 */

export type PaymentField =
  | 'datetime' | 'date' | 'time' | 'amount' | 'ref' | 'cardType' | 'card' | 'status' | 'type' | 'terminal' | 'client';

export const FIELD_LABELS: Record<PaymentField, string> = {
  datetime: 'Date and time (one column)',
  date: 'Date',
  time: 'Time',
  amount: 'Amount',
  ref: 'Transaction reference',
  cardType: 'Card type',
  card: 'Card number (masked) or last 4',
  status: 'Status / result',
  type: 'Transaction type',
  terminal: 'Terminal / device',
  client: 'Customer name',
};

export const FIELD_ORDER: PaymentField[] = ['date', 'time', 'datetime', 'amount', 'ref', 'cardType', 'card', 'status', 'type', 'terminal', 'client'];

/** Aliases in priority order (normalised: lower case, letters and digits only, single spaces). */
export const PAYMENT_ALIASES: Record<PaymentField, string[]> = {
  datetime: ['date time', 'date and time', 'transaction date time', 'transaction date and time', 'created', 'created utc', 'created date utc',
    'local date time', 'txn date time', 'timestamp', 'processed at', 'payment date time'],
  date: ['date', 'transaction date', 'txn date', 'trans date', 'local date', 'payment date', 'sale date', 'business date', 'settlement date'],
  time: ['time', 'transaction time', 'txn time', 'trans time', 'local time', 'payment time', 'sale time'],
  amount: ['total collected', 'total amount', 'transaction amount', 'txn amount', 'amount', 'total', 'gross amount', 'purchase amount',
    'sale amount', 'payment amount', 'amount aud', 'gross sales', 'amount paid', 'net amount'],
  ref: ['transaction id', 'transaction reference', 'txn reference', 'txn ref', 'reference', 'ref', 'rrn', 'receipt number', 'receipt no',
    'payment id', 'id', 'transaction number', 'auth code', 'authorisation code', 'stan'],
  cardType: ['card type', 'card brand', 'card scheme', 'scheme', 'brand', 'card', 'payment method', 'tender type', 'method'],
  card: ['card number', 'masked card number', 'masked pan', 'pan', 'pan suffix', 'last 4', 'last 4 digits', 'card last 4', 'last four'],
  status: ['status', 'result', 'response', 'response text', 'response description', 'outcome', 'approval status'],
  type: ['transaction type', 'txn type', 'type', 'trans type', 'event type'],
  terminal: ['terminal id', 'terminal', 'tid', 'device name', 'device', 'terminal name', 'location'],
  client: ['customer name', 'client name', 'customer', 'client', 'cardholder name'],
};

export function normHeader(h: string) {
  return h.replace(/^﻿/, '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}

export type ColumnMap = Partial<Record<PaymentField, number>>;

/** Best guess of which column holds which field. A column is used at most once. */
export function detectColumns(headers: string[]): ColumnMap {
  const normed = headers.map(normHeader);
  const used = new Set<number>();
  const map: ColumnMap = {};
  // Most specific fields first, so "card number" isn't taken as the card type.
  const order: PaymentField[] = ['card', 'amount', 'datetime', 'date', 'time', 'ref', 'cardType', 'status', 'type', 'terminal', 'client'];
  for (const f of order) {
    for (const alias of PAYMENT_ALIASES[f]) {
      const i = normed.findIndex((h, idx) => h === alias && !used.has(idx));
      if (i >= 0) { map[f] = i; used.add(i); break; }
    }
  }
  // One column called "Date" that also holds the time is fine: the parser reads both.
  return map;
}

export function missingRequired(map: ColumnMap): string[] {
  const missing: string[] = [];
  if (map.amount === undefined) missing.push(FIELD_LABELS.amount);
  if (map.date === undefined && map.datetime === undefined) missing.push(FIELD_LABELS.date);
  return missing;
}

/** Quote-aware split of one CSV line (enough for a header row in the browser). */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** Index of the header row: the first row with at least 2 non-empty cells that names an amount or a date. */
export function findHeaderRow(rows: string[][]): number {
  const i = rows.findIndex((r) => {
    if (r.filter((c) => c !== '').length < 2) return false;
    const m = detectColumns(r);
    return m.amount !== undefined || m.date !== undefined || m.datetime !== undefined;
  });
  return i >= 0 ? i : rows.findIndex((r) => r.filter((c) => c !== '').length >= 3);
}
