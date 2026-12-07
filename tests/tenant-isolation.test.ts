/**
 * Row-level security tests against a real Postgres (migrated + seeded).
 * They connect as crm_app, exactly like the web app, and prove one clinic
 * can never read or write another's rows, even with no WHERE clause.
 * Skipped when DATABASE_URL is not set.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import type { Db } from '@/lib/db';
import { parseFreshaAppointmentsCsv, parseFreshaClientsCsv } from '@/lib/fresha/csv';
import { parseFreshaBookingEmail } from '@/lib/fresha/email';
import { applyBookingEmail, importFreshaAppointments, importFreshaClients, setResourceAlias } from '@/lib/fresha/import';

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

let app: pg.Pool;
let hbot: string;
let cryo: string;

/** Runs fn in a transaction as crm_app with the given clinic context, then rolls back. */
async function asTenant<T>(clinicId: string | null, fn: (c: pg.PoolClient, db: Db) => Promise<T>): Promise<T> {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.clinic_id', $1, true)", [clinicId ?? '']);
    const db: Db = {
      query: async (sql, params) => (await c.query(sql, params)).rows,
      one: async (sql, params) => (await c.query(sql, params)).rows[0] ?? null,
    };
    return await fn(c, db);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

if (url) {
  beforeAll(async () => {
    app = new pg.Pool({ connectionString: url });
    // Find the demo clinics through the admin connection.
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    const rows = (await admin.query(`SELECT id, name FROM clinics WHERE name LIKE '%(Demo)'`)).rows;
    await admin.end();
    hbot = rows.find((r) => r.name.startsWith('Hyperbaric')).id;
    cryo = rows.find((r) => r.name.startsWith('Northside')).id;
  });
  afterAll(async () => app?.end());
}

d('tenant isolation (row-level security)', () => {

  it('the app role is not a superuser and cannot bypass RLS', async () => {
    const r = await app.query(`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('sees nothing at all without a clinic context', async () => {
    await asTenant(null, async (c) => {
      for (const t of ['clients', 'bookings', 'leads', 'pack_purchases', 'consents', 'audit_log', 'clinics']) {
        expect((await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n, t).toBe(0);
      }
    });
  });

  it('a clinic only sees its own rows, even with no WHERE clause', async () => {
    await asTenant(hbot, async (c) => {
      const clinics = (await c.query('SELECT DISTINCT clinic_id FROM clients')).rows.map((r) => r.clinic_id);
      expect(clinics).toEqual([hbot]);
      const bookings = (await c.query('SELECT DISTINCT clinic_id FROM bookings')).rows.map((r) => r.clinic_id);
      expect(bookings).toEqual([hbot]);
    });
    await asTenant(cryo, async (c) => {
      const n = (await c.query('SELECT count(*)::int AS n FROM clients')).rows[0].n;
      expect(n).toBe(25);
    });
  });

  it("cannot read another clinic's row by id", async () => {
    const cryoClientId = await asTenant(cryo, async (c) => (await c.query('SELECT id FROM clients LIMIT 1')).rows[0].id);
    await asTenant(hbot, async (c) => {
      expect((await c.query('SELECT * FROM clients WHERE id = $1', [cryoClientId])).rows).toHaveLength(0);
      const upd = await c.query(`UPDATE clients SET first_name = 'Hacked' WHERE id = $1`, [cryoClientId]);
      expect(upd.rowCount).toBe(0);
      const del = await c.query('DELETE FROM clients WHERE id = $1', [cryoClientId]);
      expect(del.rowCount).toBe(0);
    });
  });

  it("cannot insert rows into another clinic", async () => {
    await asTenant(hbot, async (c) => {
      await expect(c.query(`INSERT INTO clients (clinic_id, first_name) VALUES ($1, 'Sneaky')`, [cryo])).rejects.toThrow(/row-level security/);
    });
  });

  it("cannot move a row into another clinic", async () => {
    await asTenant(hbot, async (c) => {
      await expect(c.query(`UPDATE clients SET clinic_id = $1 WHERE id = (SELECT id FROM clients LIMIT 1)`, [cryo])).rejects.toThrow(/row-level security/);
    });
  });

  it('audit log is append-only', async () => {
    await asTenant(hbot, async (c) => {
      await expect(c.query(`UPDATE audit_log SET action = 'x'`)).rejects.toThrow(/permission denied/);
    });
    await asTenant(hbot, async (c) => {
      await expect(c.query('DELETE FROM audit_log')).rejects.toThrow(/permission denied/);
    });
  });

  it('the super-admin role cannot read any client table, only counts', async () => {
    const c = await app.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE crm_platform');
      const overview = (await c.query('SELECT * FROM platform_clinic_overview()')).rows;
      expect(overview.map((r) => r.name)).toEqual(expect.arrayContaining(['Hyperbaric O2 Health (Demo)', 'Northside Cryo & Float (Demo)']));
      expect(Object.keys(overview[0])).not.toEqual(expect.arrayContaining(['first_name', 'email', 'phone']));
      for (const t of ['clients', 'bookings', 'messages', 'consents', 'leads', 'users']) {
        await c.query('SAVEPOINT s');
        await expect(c.query(`SELECT 1 FROM ${t} LIMIT 1`), t).rejects.toThrow(/permission denied/);
        await c.query('ROLLBACK TO SAVEPOINT s');
      }
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('the app role cannot call the platform functions without switching role', async () => {
    await asTenant(hbot, async (c) => {
      await expect(c.query('SELECT * FROM platform_clinic_overview()')).rejects.toThrow(/permission denied/);
    });
  });
});

d('Fresha import into the database', () => {
  const fx = (f: string) => readFileSync(join(__dirname, 'fixtures', f), 'utf8');

  it('imports clients idempotently, and appointments by ref', async () => {
    await asTenant(hbot, async (_c, db) => {
      const clients = parseFreshaClientsCsv(fx('fresha-clients.csv'), 'Australia/Brisbane');
      const first = await importFreshaClients(db, hbot, clients.rows);
      expect(first).toMatchObject({ rows: 4, created: 4, updated: 0 });
      const again = await importFreshaClients(db, hbot, clients.rows);
      expect(again).toMatchObject({ created: 0, updated: 4 });
      const notes = await db.query<{ notes: string | null }>(`SELECT notes FROM clients WHERE external_id = '900001'`);
      expect(notes[0].notes).toBeNull(); // Fresha's clinical note was dropped

      const appts = parseFreshaAppointmentsCsv(fx('fresha-appointments.csv'), 'Australia/Brisbane');
      const a1 = await importFreshaAppointments(db, hbot, appts.rows);
      expect(a1).toMatchObject({ rows: 3, created: 3, updated: 0, newClients: 1 });
      const a2 = await importFreshaAppointments(db, hbot, appts.rows);
      expect(a2).toMatchObject({ created: 0, updated: 3, newClients: 0 });
      const newcomer = await db.one<{ lifecycle_stage: string }>(`SELECT lifecycle_stage FROM clients WHERE first_name = 'Brand New' AND last_name = 'Person'`);
      expect(newcomer?.lifecycle_stage).toBe('first_booking'); // booked ahead (2036 in the fixture, so it stays ahead), never visited
    });
  });

  it('applies a booking email, then a cancel for the same ref', async () => {
    await asTenant(hbot, async (_c, db) => {
      const created = parseFreshaBookingEmail(
        { subject: 'New booking: Casey Fictional on Wed, 2 Dec 2026 at 10:00am', from: null, text: 'Service: 50 min session\nResource: Chamber 2\nRef: #EMAIL01' },
        'Australia/Brisbane',
      );
      const r1 = await applyBookingEmail(db, hbot, created);
      expect(r1.status).toBe('applied');
      const lead = await db.one<{ stage: string }>(
        `SELECT ps.name AS stage FROM leads l JOIN pipeline_stages ps ON ps.id = l.pipeline_stage_id WHERE l.client_id = $1`, [r1.clientId],
      );
      expect(lead?.stage).toBe('Booked first session');

      const cancel = parseFreshaBookingEmail({ subject: 'Booking cancelled', from: null, text: 'Client: Casey Fictional\nRef: EMAIL01' }, 'Australia/Brisbane');
      const r2 = await applyBookingEmail(db, hbot, cancel);
      expect(r2).toMatchObject({ status: 'applied', bookingId: r1.bookingId });
      const b = await db.one<{ status: string }>('SELECT status FROM bookings WHERE id = $1', [r1.bookingId]);
      expect(b?.status).toBe('cancelled');
    });
  });

  it('maps Fresha team members to chambers, remembers the mapping and lets staff change it', async () => {
    await asTenant(hbot, async (_c, db) => {
      const appts = parseFreshaAppointmentsCsv(fx('fresha-appointments-screen-sample.csv'), 'Australia/Brisbane');
      await importFreshaAppointments(db, hbot, appts.rows);
      const chamberOf = async (ref: string) =>
        (await db.one<{ name: string | null }>(
          `SELECT r.name FROM bookings b LEFT JOIN resources r ON r.id = b.resource_id WHERE b.external_id = $1`, [ref],
        ))?.name ?? null;
      // Team member "Chamber 1 Seated Hyperbarics Seated" wins over the service name "…Chamber 2".
      expect(await chamberOf('A1B2C3D4')).toBe('Chamber 1');
      expect(await chamberOf('E5F6A7B8')).toBe('Chamber 2');
      expect(await chamberOf('C9D0E1F2')).toBe('Chamber 3');
      const aliases = await db.query<{ id: string; external_name: string; confirmed: boolean }>(
        `SELECT id, external_name, confirmed FROM resource_aliases ORDER BY external_name`,
      );
      expect(aliases.map((a) => a.external_name)).toEqual([
        'Chamber 1 Seated Hyperbarics Seated', 'Chamber 2 Seated Hyperbaric Seated Chamber 2', 'Chamber 3 Lying Hyperbaric Lying Chamber Lying Chamber',
      ]);
      expect(aliases.every((a) => !a.confirmed)).toBe(true);
      // No new chambers were made: the demo clinic's Chamber 1-3 were reused.
      const chambers = await db.query(`SELECT 1 FROM resources WHERE kind = 'chamber'`);
      expect(chambers).toHaveLength(3);

      // Staff say the "Chamber 1 …" team member is really Chamber 3: past bookings move, and new emails follow.
      const ch3 = (await db.one<{ id: string }>(`SELECT id FROM resources WHERE name = 'Chamber 3'`))!.id;
      const r = await setResourceAlias(db, aliases[0].id, ch3);
      expect(r?.bookingsMoved).toBe(2); // A1B2C3D4 and D3E4F5A6
      expect(await chamberOf('A1B2C3D4')).toBe('Chamber 3');

      const email = parseFreshaBookingEmail(
        { subject: 'New booking: Casey Fictional on Wed, 2 Dec 2026 at 10:00am', from: null,
          text: 'Service: 60 min session with Chamber 1 Seated Hyperbarics Seated\nRef: #EMAIL02' },
        'Australia/Brisbane',
      );
      expect(email.teamMember).toBe('Chamber 1 Seated Hyperbarics Seated');
      await applyBookingEmail(db, hbot, email);
      expect(await chamberOf('EMAIL02')).toBe('Chamber 3');

      // A cancel email with no team member keeps the chamber.
      await applyBookingEmail(db, hbot, parseFreshaBookingEmail({ subject: 'Booking cancelled', from: null, text: 'Client: Casey Fictional\nRef: EMAIL02' }, 'Australia/Brisbane'));
      expect(await chamberOf('EMAIL02')).toBe('Chamber 3');

      // A real person as team member is "not a chamber".
      const person = parseFreshaAppointmentsCsv(
        'Appt. ref.,Client,Team member,Scheduled date,Duration (mins),Status\nP1,Test Person One,Mathew Example,"30 Nov 2026, 9:00am",30min,Booked\n',
        'Australia/Brisbane',
      );
      await importFreshaAppointments(db, hbot, person.rows);
      expect(await chamberOf('P1')).toBeNull();
    });
  });

  it('keeps chamber mappings per clinic', async () => {
    await asTenant(hbot, async (c, db) => {
      await db.query(`INSERT INTO resource_aliases (clinic_id, external_name) VALUES ($1, 'Chamber 9')`, [hbot]);
      await c.query("SELECT set_config('app.clinic_id', $1, true)", [cryo]);
      expect(await db.query('SELECT 1 FROM resource_aliases')).toHaveLength(0);
      await expect(db.query(`INSERT INTO resource_aliases (clinic_id, external_name) VALUES ($1, 'x')`, [hbot])).rejects.toThrow();
    });
  });
});
