/**
 * Fresha CSV exports → normalised rows.
 *
 * Fresha has no API for a pilot clinic, so the free route is: Clients list
 * export (one-off seed) and the Appointments list report (regular upload).
 * Column names vary by report version and account settings, so headers are
 * matched against aliases rather than fixed positions.
 *
 * Only contact and booking fields are kept. Notes, gender, address and any
 * other column are dropped and reported back as "ignored", because Fresha
 * notes often contain clinical information the CRM must not store.
 */
import { parse } from 'csv-parse/sync';
import { normalizeAuPhone, normalizeEmail } from '../phone';
import {
  mapFreshaStatus,
  parseDurationMinutes,
  parseLocalDateTime,
  parseMoneyCents,
  splitName,
  type BookingStatus,
} from './parse-utils';

export function normHeader(h: string) {
  return h
    .replace(/^﻿/, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

type FieldMap<K extends string> = Record<K, string[]>;

const CLIENT_FIELDS: FieldMap<
  'externalId' | 'firstName' | 'lastName' | 'fullName' | 'mobile' | 'phone' | 'email' | 'dob' | 'addedAt' | 'source' | 'marketingEmail' | 'marketingSms' | 'marketing'
> = {
  externalId: ['client id', 'clientid', 'customer id', 'id'],
  firstName: ['first name', 'firstname', 'given name'],
  lastName: ['last name', 'lastname', 'surname', 'family name'],
  fullName: ['full name', 'client name', 'name', 'client'],
  mobile: ['mobile number', 'mobile', 'mobile phone', 'cell phone'],
  phone: ['phone', 'phone number', 'telephone', 'home phone', 'work phone'],
  email: ['email', 'email address', 'e mail'],
  dob: ['date of birth', 'birthday', 'dob', 'birth date'],
  addedAt: ['added', 'date added', 'created', 'created date', 'client since', 'created at'],
  source: ['referral source', 'client source', 'source', 'how did you hear about us'],
  marketingEmail: ['accepts email marketing', 'email marketing', 'email marketing notifications', 'email notifications marketing'],
  marketingSms: ['accepts sms marketing', 'sms marketing', 'text message marketing', 'sms marketing notifications'],
  marketing: ['accepts marketing', 'marketing notifications', 'marketing', 'marketing consent', 'subscribed'],
};

const APPOINTMENT_FIELDS: FieldMap<
  | 'ref' | 'clientId' | 'client' | 'clientEmail' | 'clientPhone' | 'service' | 'teamMember' | 'resource'
  | 'date' | 'time' | 'start' | 'duration' | 'status' | 'cancelReason' | 'price' | 'netSales' | 'createdAt'
> = {
  ref: ['appt ref', 'appt ref no', 'appointment reference', 'ref', 'ref no', 'ref number', 'reference', 'booking ref', 'booking reference', 'appointment ref', 'appointment id', 'appointment no'],
  clientId: ['client id', 'customer id'],
  client: ['client', 'client name', 'customer', 'customer name', 'full name'],
  clientEmail: ['client email', 'email', 'customer email'],
  clientPhone: ['client mobile', 'client phone', 'mobile number', 'mobile', 'phone', 'customer phone'],
  service: ['service', 'service name', 'services', 'item', 'treatment'],
  teamMember: ['team member', 'staff', 'staff member', 'employee', 'provider'],
  resource: ['resource', 'resources', 'room', 'chamber'],
  date: ['scheduled date', 'appointment date', 'date', 'start date', 'booking date'],
  time: ['time', 'start time', 'scheduled time', 'appointment time', 'appt slot', 'appointment slot'],
  start: ['scheduled date and time', 'start', 'starts at', 'start date and time', 'appointment date and time'],
  duration: ['duration', 'duration mins', 'duration min', 'duration minutes', 'length'],
  status: ['status', 'appointment status', 'booking status'],
  cancelReason: ['cancellation reason', 'cancel reason', 'cancelled reason', 'reason'],
  price: ['price', 'service price', 'sale price', 'amount', 'total'],
  netSales: ['net sales', 'net sale', 'gross sales'],
  createdAt: ['created date', 'booked date', 'created', 'booking created', 'created at'],
};

function resolveColumns<K extends string>(headers: string[], fields: FieldMap<K>) {
  const normed = headers.map(normHeader);
  const map = {} as Record<K, number | undefined>;
  const used = new Set<number>();
  // Exact alias matches first, in alias priority order.
  for (const key of Object.keys(fields) as K[]) {
    for (const alias of fields[key]) {
      const i = normed.findIndex((h, idx) => h === alias && !used.has(idx));
      if (i >= 0) {
        map[key] = i;
        used.add(i);
        break;
      }
    }
  }
  const ignored = headers.filter((_, i) => !used.has(i)).map((h) => h.replace(/^﻿/, '').trim()).filter(Boolean);
  return { map, ignored };
}

function readCsv(text: string): { headers: string[]; rows: string[][] } {
  const records: string[][] = parse(text, {
    bom: true,
    relax_column_count: true,
    skip_empty_lines: true,
    trim: true,
  });
  // Some Fresha reports start with a title line or two; the header is the first
  // row with at least 3 non-empty cells.
  const headerIdx = records.findIndex((r) => r.filter((c) => c !== '').length >= 3);
  if (headerIdx < 0) return { headers: [], rows: [] };
  return { headers: records[headerIdx], rows: records.slice(headerIdx + 1) };
}

const cell = (row: string[], i: number | undefined) => (i === undefined ? '' : (row[i] ?? '').trim());
const truthy = (s: string) => /^(y|yes|true|1|subscribed|opted in|accepted)$/i.test(s.trim());
const hasValue = (s: string) => s.trim() !== '';

// ───────────────────────── Clients ─────────────────────────

export interface ClientRow {
  line: number;
  externalId: string | null;
  firstName: string;
  lastName: string | null;
  phone: string | null;
  phoneE164: string | null;
  email: string | null;
  dob: string | null; // YYYY-MM-DD
  addedAt: Date | null;
  source: string | null;
  marketingEmail: boolean | null;
  marketingSms: boolean | null;
}

export interface ParseResult<T> {
  rows: T[];
  errors: { line: number; message: string }[];
  ignoredColumns: string[];
  missingColumns: string[];
}

export function parseFreshaClientsCsv(text: string, tz: string): ParseResult<ClientRow> {
  const { headers, rows } = readCsv(text);
  const { map, ignored } = resolveColumns(headers, CLIENT_FIELDS);
  const missing: string[] = [];
  if (map.firstName === undefined && map.fullName === undefined) missing.push('First name (or Full name)');
  if (map.mobile === undefined && map.phone === undefined && map.email === undefined) missing.push('Mobile or Email');
  const out: ParseResult<ClientRow> = { rows: [], errors: [], ignoredColumns: ignored, missingColumns: missing };
  if (missing.length) return out;

  rows.forEach((r, idx) => {
    const line = idx + 2;
    let first = cell(r, map.firstName);
    let last: string | null = cell(r, map.lastName) || null;
    if (!first) {
      const n = splitName(cell(r, map.fullName));
      first = n.first;
      last = last ?? n.last;
    }
    if (!first) {
      out.errors.push({ line, message: 'No name' });
      return;
    }
    const phone = cell(r, map.mobile) || cell(r, map.phone) || null;
    const email = normalizeEmail(cell(r, map.email));
    const dobRaw = cell(r, map.dob);
    const dobDate = dobRaw ? parseLocalDateTime(dobRaw, null, 'UTC') : null;
    const generic = cell(r, map.marketing);
    const mEmail = cell(r, map.marketingEmail);
    const mSms = cell(r, map.marketingSms);
    out.rows.push({
      line,
      externalId: cell(r, map.externalId) || null,
      firstName: first,
      lastName: last,
      phone,
      phoneE164: normalizeAuPhone(phone),
      email,
      dob: dobDate ? dobDate.toISOString().slice(0, 10) : null,
      addedAt: cell(r, map.addedAt) ? parseLocalDateTime(cell(r, map.addedAt), null, tz) : null,
      // "Imported" is Fresha's label for clients brought in from an old system, not a real source.
      source: /^imported$/i.test(cell(r, map.source)) ? null : cell(r, map.source) || null,
      marketingEmail: hasValue(mEmail) ? truthy(mEmail) : hasValue(generic) ? truthy(generic) : null,
      marketingSms: hasValue(mSms) ? truthy(mSms) : hasValue(generic) ? truthy(generic) : null,
    });
  });
  return out;
}

// ───────────────────────── Appointments ─────────────────────────

export interface AppointmentRow {
  line: number;
  ref: string | null;
  clientExternalId: string | null;
  clientName: string;
  clientEmail: string | null;
  clientPhoneE164: string | null;
  service: string | null;
  teamMember: string | null;
  /** The Resource column as written in Fresha (often empty). */
  resourceColumn: string | null;
  /** Best-guess CRM chamber name; the import uses the clinic's saved mapping first. */
  resource: string | null;
  startsAt: Date;
  durationMin: number | null;
  status: BookingStatus;
  cancelReason: string | null;
  priceCents: number | null;
  createdAt: Date | null;
}

/**
 * Chamber/room for a booking. Some clinics set chambers up in Fresha as team
 * members (the pilot clinic does: "Chamber 2 Seated Hyperbaric Seated Chamber 2"),
 * leaving Resource empty. A "Chamber N" / "Room N" inside the name is used as
 * the resource name so it lines up with the CRM's resources.
 */
export function resourceName(resource: string, teamMember: string): string | null {
  const res = /^(no resource|none|-)$/i.test(resource.trim()) ? '' : resource;
  const raw = res || (/\b(chamber|room|pod|tank|bed)\b/i.test(teamMember) ? teamMember : '');
  if (!raw) return null;
  const m = raw.match(/\b(chamber|room|pod|tank|bed)\s*(\d+)\b/i);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()} ${m[2]}` : raw;
}

export function parseFreshaAppointmentsCsv(text: string, tz: string): ParseResult<AppointmentRow> {
  const { headers, rows } = readCsv(text);
  const { map, ignored } = resolveColumns(headers, APPOINTMENT_FIELDS);
  const missing: string[] = [];
  if (map.client === undefined) missing.push('Client');
  if (map.date === undefined && map.start === undefined) missing.push('Scheduled date');
  const out: ParseResult<AppointmentRow> = { rows: [], errors: [], ignoredColumns: ignored, missingColumns: missing };
  if (missing.length) return out;

  rows.forEach((r, idx) => {
    const line = idx + 2;
    const clientName = cell(r, map.client);
    if (!clientName) {
      out.errors.push({ line, message: 'No client name (walk-in?)' });
      return;
    }
    const startsAt = map.start !== undefined && cell(r, map.start)
      ? parseLocalDateTime(cell(r, map.start), null, tz)
      : parseLocalDateTime(cell(r, map.date), cell(r, map.time), tz);
    if (!startsAt) {
      out.errors.push({ line, message: `Couldn't read the date "${cell(r, map.date) || cell(r, map.start)}"` });
      return;
    }
    const ref = cell(r, map.ref).replace(/^#/, '') || null;
    const price = parseMoneyCents(cell(r, map.price)) ?? parseMoneyCents(cell(r, map.netSales));
    out.rows.push({
      line,
      ref,
      clientExternalId: cell(r, map.clientId) || null,
      clientName,
      clientEmail: normalizeEmail(cell(r, map.clientEmail)),
      clientPhoneE164: normalizeAuPhone(cell(r, map.clientPhone)),
      service: cell(r, map.service) || null,
      teamMember: cell(r, map.teamMember) || null,
      resourceColumn: cell(r, map.resource) || null,
      resource: resourceName(cell(r, map.resource), cell(r, map.teamMember)),
      startsAt,
      durationMin: parseDurationMinutes(cell(r, map.duration)),
      status: mapFreshaStatus(cell(r, map.status)),
      cancelReason: cell(r, map.cancelReason) || null,
      priceCents: price,
      createdAt: cell(r, map.createdAt) ? parseLocalDateTime(cell(r, map.createdAt), null, tz) : null,
    });
  });
  return out;
}
