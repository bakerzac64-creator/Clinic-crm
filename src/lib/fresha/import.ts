/**
 * Writes parsed Fresha data into the CRM. Every function takes a tenant-scoped
 * Db (RLS already limits it to one clinic) plus the clinic id for inserts.
 * Fresha stays the source of truth: imports update booking rows by their
 * Fresha ref, so the same booking arriving by email and later by CSV is one row.
 */
import { createHash } from 'node:crypto';
import type { Db } from '../db';
import { recomputeLifecycle } from '../lifecycle';
import { splitName } from './parse-utils';
import { resourceName, type AppointmentRow, type ClientRow } from './csv';
import type { ParsedBookingEmail } from './email';
import { erasedClientFor } from '../privacy';

const SOURCE = 'fresha';

interface ClientMatch {
  externalId?: string | null;
  email?: string | null;
  phoneE164?: string | null;
  fullName?: string | null;
}

/** Duplicate detection: Fresha id, then email, then phone, then an unambiguous exact name. */
export async function findClient(db: Db, m: ClientMatch): Promise<string | null> {
  if (m.externalId) {
    const r = await db.one<{ id: string }>(
      `SELECT id FROM clients WHERE source_system = $1 AND external_id = $2 AND deleted_at IS NULL`,
      [SOURCE, m.externalId],
    );
    if (r) return r.id;
  }
  if (m.email) {
    const r = await db.one<{ id: string }>(
      `SELECT id FROM clients WHERE lower(email) = $1 AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY created_at LIMIT 1`,
      [m.email],
    );
    if (r) return r.id;
  }
  if (m.phoneE164) {
    const r = await db.one<{ id: string }>(
      `SELECT id FROM clients WHERE phone_e164 = $1 AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY created_at LIMIT 1`,
      [m.phoneE164],
    );
    if (r) return r.id;
  }
  if (m.fullName) {
    const rs = await db.query<{ id: string }>(
      `SELECT id FROM clients
       WHERE lower(trim(first_name || ' ' || coalesce(last_name, ''))) = lower(trim($1))
         AND deleted_at IS NULL AND merged_into_id IS NULL LIMIT 2`,
      [m.fullName],
    );
    if (rs.length === 1) return rs[0].id;
  }
  return null;
}

async function grantImportedConsent(db: Db, clinicId: string, clientId: string, channel: 'sms' | 'email') {
  const existing = await db.one(
    `SELECT 1 FROM consents WHERE client_id = $1 AND channel = $2 AND purpose = 'marketing' LIMIT 1`,
    [clientId, channel],
  );
  if (existing) return;
  await db.query(
    `INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via)
     VALUES ($1, $2, $3, 'marketing', 'granted', $4, 'import')`,
    [clinicId, clientId, channel, 'Imported from Fresha: client had opted in to marketing notifications'],
  );
}

export interface ImportStats {
  rows: number;
  created: number;
  updated: number;
  skipped: number;
  [k: string]: number;
}

export async function importFreshaClients(db: Db, clinicId: string, rows: ClientRow[]): Promise<ImportStats> {
  const stats: ImportStats = { rows: rows.length, created: 0, updated: 0, skipped: 0, consents: 0 };
  for (const r of rows) {
    const id = await findClient(db, { externalId: r.externalId, email: r.email, phoneE164: r.phoneE164 });
    // Someone who asked to be deleted stays deleted, however often the booking system's list is imported.
    if (!id && await erasedClientFor(db, clinicId, { email: r.email, phoneE164: r.phoneE164, externalId: r.externalId, sourceSystem: SOURCE })) {
      stats.skipped++;
      stats.erased = (stats.erased ?? 0) + 1;
      continue;
    }
    let clientId: string;
    if (id) {
      // Fill gaps only; never overwrite what staff have edited in the CRM.
      await db.query(
        `UPDATE clients SET
           phone = coalesce(phone, $2), phone_e164 = coalesce(phone_e164, $3), email = coalesce(email, $4),
           dob = coalesce(dob, $5), source = coalesce(source, $6),
           source_system = coalesce(source_system, $7), external_id = coalesce(external_id, $8)
         WHERE id = $1`,
        [id, r.phone, r.phoneE164, r.email, r.dob, r.source, r.externalId ? SOURCE : null, r.externalId],
      );
      clientId = id;
      stats.updated++;
    } else {
      const ins = await db.one<{ id: string }>(
        `INSERT INTO clients (clinic_id, first_name, last_name, phone, phone_e164, email, dob, source,
                              source_system, external_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, coalesce($11, now())) RETURNING id`,
        [clinicId, r.firstName, r.lastName, r.phone, r.phoneE164, r.email, r.dob, r.source ?? 'Fresha import',
         r.externalId ? SOURCE : null, r.externalId, r.addedAt],
      );
      clientId = ins!.id;
      stats.created++;
    }
    if (r.marketingEmail && r.email) {
      await grantImportedConsent(db, clinicId, clientId, 'email');
      stats.consents++;
    }
    if (r.marketingSms && r.phoneE164) {
      await grantImportedConsent(db, clinicId, clientId, 'sms');
      stats.consents++;
    }
  }
  return stats;
}

async function serviceFor(db: Db, clinicId: string, name: string | null, durationMin: number | null, priceCents: number | null) {
  if (!name) return null;
  const r = await db.one<{ id: string; duration_min: number }>(
    `SELECT id, duration_min FROM services WHERE lower(name) = lower($1)`,
    [name],
  );
  if (r) return r;
  return db.one<{ id: string; duration_min: number }>(
    `INSERT INTO services (clinic_id, name, duration_min, price_cents, source_system)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, duration_min`,
    [clinicId, name, durationMin ?? 30, priceCents ?? 0, SOURCE],
  );
}

async function resourceFor(db: Db, clinicId: string, name: string) {
  const r = await db.one<{ id: string }>(`SELECT id FROM resources WHERE lower(name) = lower($1)`, [name]);
  if (r) return r.id;
  const ins = await db.one<{ id: string }>(
    `INSERT INTO resources (clinic_id, name, kind) VALUES ($1, $2, $3) RETURNING id`,
    [clinicId, name, /chamber/i.test(name) ? 'chamber' : 'room'],
  );
  return ins!.id;
}

/**
 * The CRM chamber for a Fresha booking. Fresha names it in the Resource column, or (in clinics
 * that set chambers up as team members, like the pilot) in the Team member column. Each name is
 * remembered in resource_aliases the first time it's seen, with a best guess ("Chamber 2 Seated
 * Hyperbaric Seated Chamber 2" → Chamber 2; a person's name → no chamber). Staff can change the
 * guess on the import page, and later imports and emails follow their choice.
 */
export async function resolveResource(
  db: Db, clinicId: string, names: { resource?: string | null; teamMember?: string | null },
): Promise<{ resourceId: string | null; key: string | null }> {
  const res = (names.resource ?? '').trim();
  const resource = /^(no resource|none|-)$/i.test(res) ? '' : res;
  const team = (names.teamMember ?? '').trim();
  const key = resource || team;
  if (!key) return { resourceId: null, key: null };
  const alias = await db.one<{ resource_id: string | null }>(
    `SELECT resource_id FROM resource_aliases WHERE source_system = $1 AND lower(external_name) = lower($2)`,
    [SOURCE, key],
  );
  if (alias) return { resourceId: alias.resource_id, key };
  const guess = resourceName(resource, team);
  const resourceId = guess ? await resourceFor(db, clinicId, guess) : null;
  await db.query(
    `INSERT INTO resource_aliases (clinic_id, source_system, external_name, resource_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING`,
    [clinicId, SOURCE, key.slice(0, 200), resourceId],
  );
  return { resourceId, key: key.slice(0, 200) };
}

interface BookingInput {
  ref: string | null;
  clientId: string;
  service: string | null;
  /** Fresha's Resource and Team member names, as written in Fresha. */
  resource: string | null;
  teamMember: string | null;
  startsAt: Date;
  durationMin: number | null;
  status: 'booked' | 'cancelled' | 'no_show' | 'completed';
  cancelReason?: string | null;
  priceCents: number | null;
  /** When it was booked in Fresha (the CSV's created date). Unknown = when we first saw it. */
  createdAt?: Date | null;
}

/** Inserts or updates a booking keyed by its Fresha ref. Returns the id and whether it was new. */
export async function upsertBooking(db: Db, clinicId: string, b: BookingInput): Promise<{ id: string; created: boolean }> {
  const svc = await serviceFor(db, clinicId, b.service, b.durationMin, b.priceCents);
  const { resourceId, key: resourceKey } = await resolveResource(db, clinicId, { resource: b.resource, teamMember: b.teamMember });
  const duration = b.durationMin ?? svc?.duration_min ?? 30;
  const endsAt = new Date(b.startsAt.getTime() + duration * 60000);
  // A booking first seen in a notification email (no ref) gets its Fresha ref when the CSV brings it.
  if (b.ref) {
    await db.query(
      `UPDATE bookings SET external_id = $2
       WHERE source_system = $1 AND external_id LIKE 'auto:%' AND client_id = $3 AND starts_at = $4
         AND NOT EXISTS (SELECT 1 FROM bookings x WHERE x.source_system = $1 AND x.external_id = $2)`,
      [SOURCE, b.ref, b.clientId, b.startsAt],
    );
  }
  const externalId =
    b.ref ?? 'auto:' + createHash('sha1').update(`${b.clientId}|${b.startsAt.toISOString()}|${b.service ?? ''}`).digest('hex').slice(0, 20);

  const r = await db.one<{ id: string; created: boolean }>(
    `INSERT INTO bookings (clinic_id, client_id, service_id, resource_id, starts_at, ends_at, status, price_cents,
                           cancel_reason, source_system, external_id, external_resource_name, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, coalesce($13, now()))
     ON CONFLICT (clinic_id, source_system, external_id) WHERE external_id IS NOT NULL DO UPDATE SET
       client_id = EXCLUDED.client_id,
       service_id = coalesce(EXCLUDED.service_id, bookings.service_id),
       resource_id = CASE WHEN EXCLUDED.external_resource_name IS NOT NULL THEN EXCLUDED.resource_id ELSE bookings.resource_id END,
       external_resource_name = coalesce(EXCLUDED.external_resource_name, bookings.external_resource_name),
       starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, status = EXCLUDED.status,
       price_cents = coalesce(EXCLUDED.price_cents, bookings.price_cents),
       cancel_reason = coalesce(EXCLUDED.cancel_reason, bookings.cancel_reason),
       -- created_at = when it was booked (used for "bookings won"): Fresha's date wins when it is earlier.
       created_at = least(bookings.created_at, EXCLUDED.created_at)
     RETURNING id, (xmax = 0) AS created`,
    [clinicId, b.clientId, svc?.id ?? null, resourceId, b.startsAt, endsAt, b.status, b.priceCents, b.cancelReason ?? null, SOURCE, externalId, resourceKey, b.createdAt ?? null],
  );
  return r!;
}

/**
 * Saves staff's choice of chamber for one Fresha name and moves that name's existing bookings
 * to it. resourceId null = "not a chamber".
 */
export async function setResourceAlias(db: Db, aliasId: string, resourceId: string | null) {
  const a = await db.one<{ external_name: string }>(
    `UPDATE resource_aliases SET resource_id = $2, confirmed = true WHERE id = $1 RETURNING external_name`,
    [aliasId, resourceId],
  );
  if (!a) return null;
  const moved = await db.query(
    `UPDATE bookings SET resource_id = $3 WHERE source_system = $1 AND lower(external_resource_name) = lower($2) RETURNING id`,
    [SOURCE, a.external_name, resourceId],
  );
  return { name: a.external_name, bookingsMoved: moved.length };
}

export async function importFreshaAppointments(db: Db, clinicId: string, rows: AppointmentRow[]): Promise<ImportStats> {
  const stats: ImportStats = { rows: rows.length, created: 0, updated: 0, skipped: 0, newClients: 0 };
  const touched = new Set<string>();
  for (const r of rows) {
    let clientId = await findClient(db, {
      externalId: r.clientExternalId, email: r.clientEmail, phoneE164: r.clientPhoneE164, fullName: r.clientName,
    });
    // Past visits of someone who asked to be deleted count towards the clinic's numbers, anonymously.
    if (!clientId) {
      clientId = await erasedClientFor(db, clinicId, {
        email: r.clientEmail, phoneE164: r.clientPhoneE164, externalId: r.clientExternalId, sourceSystem: SOURCE,
      });
    }
    if (!clientId) {
      const n = splitName(r.clientName);
      const ins = await db.one<{ id: string }>(
        `INSERT INTO clients (clinic_id, first_name, last_name, email, phone_e164, source, source_system, external_id)
         VALUES ($1, $2, $3, $4, $5, 'Fresha import', $6, $7) RETURNING id`,
        [clinicId, n.first, n.last, r.clientEmail, r.clientPhoneE164, r.clientExternalId ? SOURCE : null, r.clientExternalId],
      );
      clientId = ins!.id;
      stats.newClients++;
    }
    const res = await upsertBooking(db, clinicId, {
      ref: r.ref, clientId, service: r.service, resource: r.resourceColumn, teamMember: r.teamMember, startsAt: r.startsAt,
      durationMin: r.durationMin, status: r.status, cancelReason: r.cancelReason, priceCents: r.priceCents, createdAt: r.createdAt,
    });
    if (res.created) stats.created++;
    else stats.updated++;
    touched.add(clientId);
  }
  await recomputeLifecycle(db, [...touched]);
  return stats;
}

export interface EmailApplyResult {
  status: 'applied' | 'ignored' | 'failed';
  bookingId: string | null;
  clientId: string | null;
  message: string;
}

/** Applies one parsed notification email. Cancels only touch bookings we can find or fully describe. */
export async function applyBookingEmail(db: Db, clinicId: string, p: ParsedBookingEmail): Promise<EmailApplyResult> {
  if (p.kind === 'unknown') return { status: 'ignored', bookingId: null, clientId: null, message: 'Not a booking notification' };

  if (p.kind === 'cancelled' && p.ref) {
    const existing = await db.one<{ id: string; client_id: string }>(
      `UPDATE bookings SET status = 'cancelled' WHERE source_system = $1 AND external_id = $2 RETURNING id, client_id`,
      [SOURCE, p.ref],
    );
    if (existing) {
      await recomputeLifecycle(db, [existing.client_id]);
      return { status: 'applied', bookingId: existing.id, clientId: existing.client_id, message: `Cancelled booking ${p.ref}` };
    }
  }
  if (!p.clientName || !p.startsAt) {
    return { status: 'failed', bookingId: null, clientId: null, message: `Couldn't read: ${p.missing.join(', ')}` };
  }

  let clientId = await findClient(db, { email: p.clientEmail, phoneE164: p.clientPhoneE164, fullName: p.clientName });
  let newClient = false;
  if (!clientId) {
    const n = splitName(p.clientName);
    const ins = await db.one<{ id: string }>(
      `INSERT INTO clients (clinic_id, first_name, last_name, email, phone_e164, source)
       VALUES ($1, $2, $3, $4, $5, 'Fresha online booking') RETURNING id`,
      [clinicId, n.first, n.last, p.clientEmail, p.clientPhoneE164],
    );
    clientId = ins!.id;
    newClient = true;
  }

  // Fresha's notification has no ref: a cancel or repeat of a known booking is matched on client + start time.
  let ref = p.ref;
  if (!ref && !newClient) {
    const same = await db.one<{ external_id: string }>(
      `SELECT external_id FROM bookings
       WHERE source_system = $1 AND client_id = $2 AND starts_at = $3 AND external_id IS NOT NULL
       ORDER BY (status = 'booked') DESC, created_at DESC LIMIT 1`,
      [SOURCE, clientId, p.startsAt],
    );
    ref = same?.external_id ?? null;
  }

  const b = await upsertBooking(db, clinicId, {
    ref, clientId, service: p.service, resource: p.resource, teamMember: p.teamMember, startsAt: p.startsAt,
    durationMin: p.durationMin, status: p.kind === 'cancelled' ? 'cancelled' : 'booked', priceCents: p.priceCents,
  });

  // A brand-new person booking online goes straight onto the pipeline as "Booked first session".
  if (newClient && p.kind === 'created') {
    const stage = await db.one<{ id: string }>(
      `SELECT id FROM pipeline_stages WHERE NOT is_won AND NOT is_lost AND name ILIKE '%booked%' ORDER BY position LIMIT 1`,
    );
    if (stage) {
      await db.query(
        `INSERT INTO leads (clinic_id, client_id, pipeline_stage_id, source) VALUES ($1, $2, $3, 'Fresha online booking')`,
        [clinicId, clientId, stage.id],
      );
    }
  }
  await recomputeLifecycle(db, [clientId]);
  const verb = p.kind === 'created' ? 'Added' : p.kind === 'rescheduled' ? 'Rescheduled' : 'Cancelled';
  return { status: 'applied', bookingId: b.id, clientId, message: `${verb} booking${p.ref ? ' ' + p.ref : ''} for ${p.clientName}` };
}
