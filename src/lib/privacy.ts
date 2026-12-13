/**
 * Privacy requests.
 *
 * Erasing a client ("please delete my details"): their name, contact details,
 * notes, message wording, website form answers, voicemail text, feedback and
 * testimonials are wiped or deleted. Their bookings, packs and payments stay,
 * linked to an anonymous "Deleted client" record, so the clinic's numbers (visits,
 * revenue, utilisation) stay right. One-way hashes of their email, mobile and
 * booking-system id are kept so the next import recognises them and doesn't
 * bring them back; nothing readable is kept.
 *
 * Closing a clinic: see closeClinic and db/migrations/0021_privacy.sql.
 */
import { createHash } from 'node:crypto';
import type { Db } from './db';
import { normalizeAuPhone, normalizeEmail } from './phone';

export const ERASED_FIRST_NAME = 'Deleted';
export const ERASED_LAST_NAME = 'client';
/** Days between a clinic closing and its data being deleted. */
export const CLOSED_CLINIC_RETENTION_DAYS = 60;

type KeyKind = 'email' | 'phone' | 'external';

/** One-way key for an identifier, unique to the clinic (the same email at two clinics hashes differently). */
export function erasureKey(clinicId: string, kind: KeyKind, value: string): string {
  return createHash('sha256').update(`${clinicId}|${kind}|${value}`).digest('hex');
}

function keysFor(clinicId: string, ids: { email?: string | null; phoneE164?: string | null; externalId?: string | null; sourceSystem?: string | null }) {
  const keys: string[] = [];
  const email = normalizeEmail(ids.email ?? null);
  if (email) keys.push(erasureKey(clinicId, 'email', email));
  const phone = ids.phoneE164 ? normalizeAuPhone(ids.phoneE164) ?? ids.phoneE164 : null;
  if (phone) keys.push(erasureKey(clinicId, 'phone', phone));
  if (ids.externalId) keys.push(erasureKey(clinicId, 'external', `${ids.sourceSystem ?? ''}:${ids.externalId}`));
  return keys;
}

/**
 * The erased client these identifiers belong to, if any. Importers call this
 * first: a match means "this person asked to be deleted", so don't recreate
 * or refill them (bookings may still be attached to the anonymous record).
 */
export async function erasedClientFor(
  db: Db, clinicId: string, ids: { email?: string | null; phoneE164?: string | null; externalId?: string | null; sourceSystem?: string | null },
): Promise<string | null> {
  const keys = keysFor(clinicId, ids);
  if (!keys.length) return null;
  const r = await db.one<{ client_id: string }>(
    `SELECT client_id FROM client_erasures WHERE key_hash = ANY($1) ORDER BY created_at LIMIT 1`, [keys],
  );
  return r?.client_id ?? null;
}

export interface EraseResult { ok: boolean; error?: string; bookingsKept?: number }

/** Erases one client. Runs inside the caller's tenant transaction. */
export async function eraseClient(db: Db, clinicId: string, clientId: string): Promise<EraseResult> {
  const c = await db.one<{ email: string | null; phone_e164: string | null; external_id: string | null; source_system: string | null; deleted_at: Date | null }>(
    `SELECT email, phone_e164, external_id, source_system, deleted_at FROM clients WHERE id = $1 FOR UPDATE`, [clientId],
  );
  if (!c) return { ok: false, error: 'Client not found.' };
  if (c.deleted_at) return { ok: false, error: 'This client has already been deleted.' };

  for (const key of keysFor(clinicId, { email: c.email, phoneE164: c.phone_e164, externalId: c.external_id, sourceSystem: c.source_system })) {
    await db.query(
      `INSERT INTO client_erasures (clinic_id, client_id, key_hash) VALUES ($1, $2, $3) ON CONFLICT (clinic_id, key_hash) DO NOTHING`,
      [clinicId, clientId, key],
    );
  }

  // Booking notification emails we read for them hold their name and contact details.
  await db.query(
    `UPDATE inbound_emails SET parsed = '{}'::jsonb, subject = NULL
     WHERE booking_id IN (SELECT id FROM bookings WHERE client_id = $1)
        OR ($2::text IS NOT NULL AND lower(parsed->>'clientEmail') = lower($2))
        OR ($3::text IS NOT NULL AND parsed->>'clientPhoneE164' = $3)`,
    [clientId, c.email, c.phone_e164],
  );
  await db.query(`UPDATE messages SET body = '[deleted]', subject = NULL, to_address = NULL, error = NULL WHERE client_id = $1`, [clientId]);
  await db.query(`UPDATE conversations SET handoff_reason = NULL, status = 'closed' WHERE client_id = $1`, [clientId]);
  await db.query(`UPDATE form_submissions SET payload = '{}'::jsonb, consent_snapshot = NULL, referrer = NULL, ip_hash = NULL WHERE client_id = $1`, [clientId]);
  await db.query(`UPDATE missed_calls SET from_e164 = NULL, voicemail_text = NULL, recording_sid = NULL WHERE client_id = $1`, [clientId]);
  await db.query(`UPDATE review_requests SET private_feedback = NULL WHERE client_id = $1`, [clientId]);
  await db.query(`DELETE FROM reviews WHERE client_id = $1`, [clientId]);
  await db.query(`UPDATE tasks SET title = 'Follow up (client deleted)' WHERE client_id = $1`, [clientId]);
  await db.query(`UPDATE tasks SET done_at = coalesce(done_at, now()) WHERE client_id = $1`, [clientId]);
  await db.query(`UPDATE leads SET lost_reason = NULL WHERE client_id = $1`, [clientId]);
  // Nothing is sent to them again: no address left, and no consent on file.
  await db.query(`UPDATE messages SET status = 'rejected' WHERE client_id = $1 AND status IN ('pending_approval','queued')`, [clientId]);
  await db.query(`DELETE FROM consents WHERE client_id = $1`, [clientId]);
  await db.query(
    `UPDATE clients SET first_name = $2, last_name = $3, phone = NULL, phone_e164 = NULL, email = NULL, dob = NULL,
       notes = NULL, tags = '{}', external_id = NULL, email_invalid_at = NULL, email_invalid_reason = NULL,
       no_auto_text = true, deleted_at = now()
     WHERE id = $1`,
    [clientId, ERASED_FIRST_NAME, ERASED_LAST_NAME],
  );
  const kept = await db.one<{ n: number }>(`SELECT count(*) AS n FROM bookings WHERE client_id = $1`, [clientId]);
  return { ok: true, bookingsKept: kept?.n ?? 0 };
}

/**
 * Closes the clinic: everyone is signed out of it at once, nothing more is sent,
 * and its data is deleted after CLOSED_CLINIC_RETENTION_DAYS unless the founder reopens it.
 */
export async function closeClinic(db: Db, clinicId: string, reason: string | null): Promise<{ deleteAfter: Date }> {
  const r = await db.one<{ delete_after: Date }>(
    `UPDATE clinics SET status = 'closed', closed_at = now(), close_reason = $2,
       delete_after = now() + make_interval(days => $3)
     WHERE id = $1 RETURNING delete_after`,
    [clinicId, reason?.slice(0, 500) || null, CLOSED_CLINIC_RETENTION_DAYS],
  );
  await db.query(`UPDATE messages SET status = 'rejected', error = 'Clinic closed' WHERE status IN ('pending_approval','queued')`);
  return { deleteAfter: new Date(r!.delete_after) };
}

// ── Exports ──

export type ExportKind = 'clients' | 'bookings' | 'payments' | 'messages';
export const EXPORT_KINDS: { kind: ExportKind; label: string }[] = [
  { kind: 'clients', label: 'Clients (name, contact details, stage, how they heard about you)' },
  { kind: 'bookings', label: 'Bookings (date, client, service, room, status, price)' },
  { kind: 'payments', label: 'Payments (date, amount, method, matched client)' },
  { kind: 'messages', label: 'Texts and emails (date, client, channel, wording, status)' },
];

const EXPORT_SQL: Record<ExportKind, string> = {
  clients: `SELECT c.first_name, c.last_name, c.email, c.phone_e164 AS mobile, c.dob, c.lifecycle_stage, c.source,
              c.last_visit_at, c.created_at
            FROM clients c WHERE c.deleted_at IS NULL AND c.merged_into_id IS NULL ORDER BY c.last_name NULLS LAST, c.first_name`,
  bookings: `SELECT b.starts_at, b.ends_at, c.first_name, c.last_name, s.name AS service, r.name AS room, b.status,
               b.price_cents / 100.0 AS price, b.cancel_reason, b.source_system, b.external_id AS booking_ref
             FROM bookings b JOIN clients c ON c.id = b.client_id
             LEFT JOIN services s ON s.id = b.service_id LEFT JOIN resources r ON r.id = b.resource_id
             ORDER BY b.starts_at`,
  payments: `SELECT p.paid_at, p.amount_cents / 100.0 AS amount, p.kind, p.provider, p.via, p.card_type, p.card_last4,
               c.first_name, c.last_name, p.matched
             FROM payments p LEFT JOIN clients c ON c.id = p.client_id ORDER BY p.paid_at`,
  messages: `SELECT coalesce(m.sent_at, m.created_at) AS at, c.first_name, c.last_name, m.channel, m.direction, m.purpose,
               m.subject, m.body, m.status
             FROM messages m JOIN clients c ON c.id = m.client_id ORDER BY coalesce(m.sent_at, m.created_at)`,
};

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  // Stop spreadsheet apps running a cell as a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: Record<string, unknown>[], columns?: string[]): string {
  const cols = columns ?? (rows[0] ? Object.keys(rows[0]) : []);
  return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n';
}

export async function exportCsv(db: Db, kind: ExportKind): Promise<string> {
  const rows = await db.query<Record<string, unknown>>(EXPORT_SQL[kind]);
  return toCsv(rows);
}
