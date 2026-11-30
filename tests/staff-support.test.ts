/**
 * Staff invites and owner-granted support access.
 * The database part needs a migrated + seeded DATABASE_URL and is skipped without one.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import { overridesFor, permissionsFor, supportPermissions, wouldLeaveNoOwner } from '@/lib/permissions';

describe('staff permission helpers', () => {
  it('stores only differences from the role defaults', () => {
    expect(overridesFor('marketing', ['dashboard.view'])).toEqual({});
    expect(overridesFor('marketing', ['dashboard.view', 'clients.contact_details'])).toEqual({ 'clients.contact_details': true });
    expect(overridesFor('manager', ['clients.contact_details', 'import.run', 'dashboard.view'])).toEqual({ 'revenue.view': false });
    const o = overridesFor('manager', ['clients.contact_details', 'dashboard.view']);
    expect(permissionsFor('manager', o).has('import.run')).toBe(false);
    expect(permissionsFor('manager', o).has('clients.write')).toBe(true);
  });

  it('support never gets contact details, revenue, staff, settings or exports', () => {
    for (const scope of ['read', 'read_write'] as const) {
      const p = supportPermissions(scope);
      for (const banned of ['clients.contact_details', 'revenue.view', 'staff.manage', 'settings.manage', 'export.all'] as const) {
        expect(p.has(banned), `${scope} ${banned}`).toBe(false);
      }
    }
    expect(supportPermissions('read').has('clients.write')).toBe(false);
    expect(supportPermissions('read_write').has('clients.write')).toBe(true);
  });

  it('keeps at least one active owner', () => {
    const team = [
      { user_id: 'a', role: 'owner' as const, status: 'active' },
      { user_id: 'b', role: 'manager' as const, status: 'active' },
    ];
    expect(wouldLeaveNoOwner(team, { userId: 'a', role: 'manager' })).toBe(true);
    expect(wouldLeaveNoOwner(team, { userId: 'a', status: 'disabled' })).toBe(true);
    expect(wouldLeaveNoOwner(team, { userId: 'a', removed: true })).toBe(true);
    expect(wouldLeaveNoOwner(team, { userId: 'b', role: 'owner' })).toBe(false);
    expect(wouldLeaveNoOwner([...team, { user_id: 'c', role: 'owner', status: 'active' }], { userId: 'a', removed: true })).toBe(false);
  });
});

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

let app: pg.Pool;
let hbot: string;
let cryo: string;
let ownerId: string;
let adminId: string;

/** One rolled-back transaction as crm_app. */
async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    return await fn(c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}
const setCtx = (c: pg.PoolClient, clinic: string | null, user: string | null) =>
  c.query("SELECT set_config('app.clinic_id', $1, true), set_config('app.user_id', $2, true)", [clinic ?? '', user ?? '']);

if (url) {
  beforeAll(async () => {
    app = new pg.Pool({ connectionString: url });
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    const clinics = (await admin.query(`SELECT id, name FROM clinics WHERE name LIKE '%(Demo)'`)).rows;
    hbot = clinics.find((r) => r.name.startsWith('Hyperbaric')).id;
    cryo = clinics.find((r) => r.name.startsWith('Northside')).id;
    ownerId = (await admin.query(`SELECT id FROM users WHERE email = 'owner@hbot.demo'`)).rows[0].id;
    adminId = (await admin.query(`SELECT id FROM users WHERE email = 'admin@crm.demo'`)).rows[0].id;
    await admin.end();
  });
  afterAll(async () => app?.end());
}

d('invites (database)', () => {
  it('an invite link finds only its own open invite, and other clinics cannot see it', async () => {
    await tx(async (c) => {
      await setCtx(c, hbot, ownerId);
      const ins = `INSERT INTO invites (clinic_id, email, role, token_hash, invited_by, expires_at, accepted_at)
                   VALUES ($1, $2, 'front_desk', $3, $4, $5, $6)`;
      await c.query(ins, [hbot, 'open@example.com', 'hash-open', ownerId, new Date(Date.now() + 86400e3), null]);
      await c.query(ins, [hbot, 'old@example.com', 'hash-expired', ownerId, new Date(Date.now() - 1000), null]);
      await c.query(ins, [hbot, 'used@example.com', 'hash-used', ownerId, new Date(Date.now() + 86400e3), new Date()]);

      await setCtx(c, null, null);
      const open = (await c.query('SELECT * FROM invite_by_token($1)', ['hash-open'])).rows;
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ clinic_id: hbot, email: 'open@example.com', role: 'front_desk', clinic_name: 'Hyperbaric O2 Health (Demo)' });
      expect((await c.query('SELECT * FROM invite_by_token($1)', ['hash-expired'])).rows).toHaveLength(0);
      expect((await c.query('SELECT * FROM invite_by_token($1)', ['hash-used'])).rows).toHaveLength(0);
      expect((await c.query('SELECT * FROM invite_by_token($1)', ['nope'])).rows).toHaveLength(0);
      expect((await c.query('SELECT count(*)::int AS n FROM invites')).rows[0].n).toBe(0);

      await setCtx(c, cryo, null);
      expect((await c.query('SELECT count(*)::int AS n FROM invites')).rows[0].n).toBe(0);
    });
  });
});

d('support access (database)', () => {
  async function grant(c: pg.PoolClient, expiresInMs: number, revoked = false) {
    await setCtx(c, hbot, ownerId);
    await c.query(
      `INSERT INTO support_grants (clinic_id, granted_by, support_user_id, scope, reason, expires_at, revoked_at)
       VALUES ($1, $2, $3, 'read', 'Check imports', $4, $5)`,
      [hbot, ownerId, adminId, new Date(Date.now() + expiresInMs), revoked ? new Date() : null],
    );
  }

  it('the console lists only live grants made to the signed-in support person', async () => {
    await tx(async (c) => {
      await grant(c, 3600e3);
      await grant(c, -1000);
      await grant(c, 3600e3, true);
      await setCtx(c, null, adminId);
      await c.query('SET LOCAL ROLE crm_platform');
      const rows = (await c.query('SELECT * FROM my_support_grants()')).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ clinic_id: hbot, scope: 'read', clinic_name: 'Hyperbaric O2 Health (Demo)' });
      await c.query("SELECT set_config('app.user_id', $1, true)", [ownerId]);
      expect((await c.query('SELECT * FROM my_support_grants()')).rows).toHaveLength(0);
      await c.query('SAVEPOINT s');
      await expect(c.query('SELECT 1 FROM support_grants')).rejects.toThrow(/permission denied/);
      await c.query('ROLLBACK TO SAVEPOINT s');
      await expect(c.query('SELECT 1 FROM invites')).rejects.toThrow(/permission denied/);
    });
  });

  it('the app role cannot call the console function', async () => {
    await tx(async (c) => {
      await expect(c.query('SELECT * FROM my_support_grants()')).rejects.toThrow(/permission denied/);
    });
  });

  it('grants cannot last more than 7 days', async () => {
    await tx(async (c) => {
      await expect(grant(c, 8 * 86400e3)).rejects.toThrow(/support_grants_max_7_days/);
    });
  });

  it('a read-only support transaction can read but the database refuses writes', async () => {
    const c = await app.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET TRANSACTION READ ONLY');
      await setCtx(c, hbot, adminId);
      expect((await c.query('SELECT count(*)::int AS n FROM clients')).rows[0].n).toBeGreaterThan(0);
      await expect(c.query(`UPDATE clients SET first_name = first_name WHERE true`)).rejects.toThrow(/read-only transaction/);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
