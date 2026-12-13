/**
 * Privacy tools against the seeded demo database, as crm_app (row-level security on):
 * erasing a client, imports not bringing them back, CSV exports, and closing a clinic.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import type { Db } from '@/lib/db';
import { importFreshaAppointments, importFreshaClients } from '@/lib/fresha/import';
import { closeClinic, ERASED_FIRST_NAME, eraseClient, erasureKey, exportCsv, toCsv } from '@/lib/privacy';

describe('CSV export', () => {
  it('quotes commas and stops spreadsheet formulas', () => {
    expect(toCsv([{ a: 'Sam, Lee', b: '=HYPERLINK("x")', c: null, d: 5 }])).toBe('a,b,c,d\r\n"Sam, Lee","\'=HYPERLINK(""x"")",,5\r\n');
    expect(toCsv([])).toBe('\r\n');
  });

  it('hashes identifiers per clinic', () => {
    expect(erasureKey('c1', 'email', 'a@b.com')).not.toBe(erasureKey('c2', 'email', 'a@b.com'));
    expect(erasureKey('c1', 'email', 'a@b.com')).toMatch(/^[0-9a-f]{64}$/);
  });
});

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
let app: pg.Pool;
let admin: pg.Client;
let hbot: string;
let cryo: string;

if (url) {
  beforeAll(async () => {
    app = new pg.Pool({ connectionString: url, max: 3 });
    admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    const rows = (await admin.query(`SELECT id, name FROM clinics WHERE name LIKE '%(Demo)'`)).rows;
    hbot = rows.find((r) => r.name.startsWith('Hyperbaric')).id;
    cryo = rows.find((r) => r.name.startsWith('Northside')).id;
  });
  afterAll(async () => {
    await admin?.end();
    await app?.end();
  });
}

/** Runs fn as crm_app inside one clinic, then rolls everything back. */
async function inClinic<T>(clinicId: string, fn: (db: Db, c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.clinic_id', $1, true)", [clinicId]);
    return await fn({
      query: async (sql, params) => (await c.query(sql, params)).rows,
      one: async (sql, params) => (await c.query(sql, params)).rows[0] ?? null,
    }, c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

d('erasing a client', () => {
  it('wipes their details and wording, keeps anonymous bookings, and imports do not bring them back', async () => {
    await inClinic(hbot, async (db) => {
      const c = (await db.one<{ id: string; first_name: string; last_name: string; email: string; phone_e164: string }>(
        `SELECT c.id, c.first_name, c.last_name, c.email, c.phone_e164 FROM clients c
         WHERE c.email IS NOT NULL AND c.phone_e164 IS NOT NULL AND c.deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM bookings b WHERE b.client_id = c.id)
           AND NOT EXISTS (SELECT 1 FROM clients o WHERE o.id <> c.id AND o.deleted_at IS NULL
                           AND (lower(o.email) = lower(c.email) OR o.phone_e164 = c.phone_e164))
         LIMIT 1`,
      ))!;
      const bookingsBefore = (await db.one<{ n: number }>('SELECT count(*) AS n FROM bookings WHERE client_id = $1', [c.id]))!.n;
      await db.query(
        `INSERT INTO messages (clinic_id, client_id, channel, direction, body, purpose, status, scheduled_for)
         VALUES ($1, $2, 'sms', 'out', 'Hi ' || $3 || ', see you soon', 'transactional', 'queued', now())`, [hbot, c.id, c.first_name],
      );
      await db.query(`INSERT INTO tasks (clinic_id, client_id, title) VALUES ($1, $2, 'Call ' || $3)`, [hbot, c.id, c.first_name]);

      const r = await eraseClient(db, hbot, c.id);
      expect(r).toEqual({ ok: true, bookingsKept: bookingsBefore });
      expect(await eraseClient(db, hbot, c.id)).toMatchObject({ ok: false });

      const after = await db.one<Record<string, unknown>>('SELECT * FROM clients WHERE id = $1', [c.id]);
      expect(after).toMatchObject({ first_name: ERASED_FIRST_NAME, email: null, phone: null, phone_e164: null, notes: null, dob: null, external_id: null });
      expect(after!.deleted_at).not.toBeNull();
      const leftovers = JSON.stringify([
        await db.query('SELECT body, subject, to_address FROM messages WHERE client_id = $1', [c.id]),
        await db.query('SELECT title FROM tasks WHERE client_id = $1', [c.id]),
        await db.query('SELECT payload FROM form_submissions WHERE client_id = $1', [c.id]),
        await db.query('SELECT * FROM consents WHERE client_id = $1', [c.id]),
        await db.query('SELECT * FROM reviews WHERE client_id = $1', [c.id]),
      ]);
      for (const v of [c.email, c.phone_e164, c.last_name]) if (v) expect(leftovers).not.toContain(v);
      expect((await db.query(`SELECT 1 FROM messages WHERE client_id = $1 AND status IN ('queued','pending_approval')`, [c.id]))).toHaveLength(0);
      expect((await db.one<{ n: number }>('SELECT count(*) AS n FROM bookings WHERE client_id = $1', [c.id]))!.n).toBe(bookingsBefore);

      // The client list from the booking system still has them: they stay deleted.
      const stats = await importFreshaClients(db, hbot, [{
        line: 2, externalId: null, firstName: c.first_name, lastName: c.last_name, phone: null, phoneE164: c.phone_e164,
        email: c.email.toUpperCase(), dob: null, addedAt: null, source: null, marketingEmail: true, marketingSms: true,
      }]);
      expect(stats).toMatchObject({ created: 0, skipped: 1, erased: 1 });
      // A past appointment of theirs is counted against the anonymous record, not a re-created client.
      const appt = await importFreshaAppointments(db, hbot, [{
        line: 2, ref: 'erase-test-1', clientExternalId: null, clientName: `${c.first_name} ${c.last_name}`, clientEmail: c.email, clientPhoneE164: null,
        service: null, teamMember: null, resourceColumn: null, resource: null, startsAt: new Date('2026-10-01T00:00:00Z'),
        durationMin: 60, status: 'completed', cancelReason: null, priceCents: 5500, createdAt: null,
      }]);
      expect(appt.newClients).toBe(0);
      expect(await db.one(`SELECT client_id FROM bookings WHERE external_id = 'erase-test-1'`)).toEqual({ client_id: c.id });
      expect(await db.query(`SELECT 1 FROM clients WHERE lower(email) = lower($1)`, [c.email])).toHaveLength(0);
    });
  });

  it("can't touch another clinic's client", async () => {
    await inClinic(cryo, async (db) => {
      const other = (await admin.query(`SELECT id FROM clients WHERE clinic_id = $1 AND deleted_at IS NULL LIMIT 1`, [hbot])).rows[0].id;
      expect(await eraseClient(db, cryo, other)).toEqual({ ok: false, error: 'Client not found.' });
    });
  });

  it('exports only this clinic, and never deleted clients', async () => {
    await inClinic(cryo, async (db) => {
      const csv = await exportCsv(db, 'clients');
      const n = (await admin.query(`SELECT count(*)::int AS n FROM clients WHERE clinic_id = $1 AND deleted_at IS NULL AND merged_into_id IS NULL`, [cryo])).rows[0].n;
      expect(csv.trim().split('\r\n')).toHaveLength(n + 1);
      const hbotEmail = (await admin.query(`SELECT email FROM clients WHERE clinic_id = $1 AND email IS NOT NULL LIMIT 1`, [hbot])).rows[0].email;
      expect(csv).not.toContain(hbotEmail);
      for (const k of ['bookings', 'payments', 'messages'] as const) expect(typeof await exportCsv(db, k)).toBe('string');
    });
  });
});

d('closing a clinic', () => {
  it('closes now, deletes only after 60 days, cascades everything, and the founder can reopen before then', async () => {
    // A throwaway clinic with a client and a booking.
    const id = (await admin.query(`INSERT INTO clinics (name, timezone, status) VALUES ('Purge Test Clinic', 'Australia/Brisbane', 'active') RETURNING id`)).rows[0].id;
    try {
      const clientId = (await admin.query(`INSERT INTO clients (clinic_id, first_name) VALUES ($1, 'Pat') RETURNING id`, [id])).rows[0].id;
      await admin.query(`INSERT INTO bookings (clinic_id, client_id, starts_at, ends_at, status) VALUES ($1, $2, now(), now() + interval '1 hour', 'booked')`, [id, clientId]);

      const c = await app.connect();
      try {
        await c.query('BEGIN');
        await c.query("SELECT set_config('app.clinic_id', $1, true)", [id]);
        const r = await closeClinic({ query: async (s, p) => (await c.query(s, p)).rows, one: async (s, p) => (await c.query(s, p)).rows[0] ?? null }, id, 'Moving on');
        expect(r.deleteAfter.getTime()).toBeGreaterThan(Date.now() + 59 * 86400e3);
        await c.query('COMMIT');
        // Not yet due: nothing is deleted.
        expect((await c.query('SELECT purge_closed_clinics() AS n')).rows[0].n).toBe(0);
      } finally {
        c.release();
      }
      expect((await admin.query('SELECT status FROM clinics WHERE id = $1', [id])).rows[0].status).toBe('closed');

      // The founder console can reopen it, and only into active/trial.
      const p = await app.connect();
      try {
        await p.query('BEGIN');
        await p.query('SET LOCAL ROLE crm_platform');
        await p.query('SAVEPOINT s');
        await expect(p.query(`SELECT first_name FROM clients LIMIT 1`)).rejects.toThrow(/permission denied/);
        await p.query('ROLLBACK TO SAVEPOINT s');
        const re = await p.query(`UPDATE clinics SET status = 'active', delete_after = NULL WHERE id = $1 AND status = 'closed'`, [id]);
        expect(re.rowCount).toBe(1);
        await p.query('SAVEPOINT t');
        await expect(p.query(`UPDATE clinics SET status = 'active' WHERE id = $1`, [hbot])).resolves.toMatchObject({ rowCount: 0 });
        await p.query('ROLLBACK');
      } finally {
        p.release();
      }

      // 60 days later: the scheduler's purge deletes the clinic and everything in it.
      await admin.query(`UPDATE clinics SET delete_after = now() - interval '1 minute' WHERE id = $1`, [id]);
      const n = (await app.query('SELECT purge_closed_clinics() AS n')).rows[0].n;
      expect(n).toBe(1);
      expect((await admin.query('SELECT 1 FROM clinics WHERE id = $1', [id])).rows).toHaveLength(0);
      expect((await admin.query('SELECT 1 FROM clients WHERE clinic_id = $1 UNION ALL SELECT 1 FROM bookings WHERE clinic_id = $1', [id])).rows).toHaveLength(0);
      // Open clinics are never touched.
      expect((await admin.query(`SELECT count(*)::int AS n FROM clinics WHERE id = ANY($1)`, [[hbot, cryo]])).rows[0].n).toBe(2);
    } finally {
      await admin.query('DELETE FROM clinics WHERE id = $1', [id]);
    }
  });
});
