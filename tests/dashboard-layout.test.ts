/**
 * Dashboard layout: cleaning saved layouts, and that each person's layout is theirs alone.
 * The database part needs a migrated + seeded DATABASE_URL and is skipped without one.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import { DASHBOARD_BOXES, defaultLayout, isDefaultLayout, moveItem, nextSize, normaliseLayout } from '@/lib/dashboard-layout';

describe('dashboard layout helpers', () => {
  it('falls back to the default for missing or junk layouts', () => {
    expect(normaliseLayout(null)).toEqual(defaultLayout());
    expect(normaliseLayout('nope')).toEqual(defaultLayout());
    expect(isDefaultLayout(normaliseLayout([]))).toBe(true);
  });

  it('keeps the saved order, drops unknown boxes and duplicates, and fixes bad sizes', () => {
    const l = normaliseLayout([
      { id: 'packs', size: 'full', hidden: true },
      { id: 'made-up', size: 'full' },
      { id: 'packs', size: 'half' },
      { id: 'follow-up', size: 'quarter' }, // follow-up is full width only
      { id: '<script>', size: 'half' },
    ]);
    expect(l[0]).toEqual({ id: 'packs', size: 'full', hidden: true });
    expect(l.find((x) => x.id === 'follow-up')?.size).toBe('full');
    expect(l.map((x) => x.id).sort()).toEqual(DASHBOARD_BOXES.map((b) => b.id).sort());
  });

  it('puts boxes added since the layout was saved next to their default neighbour', () => {
    const saved = defaultLayout().filter((x) => x.id !== 'kpi-leads').reverse();
    const l = normaliseLayout(saved);
    const i = l.findIndex((x) => x.id === 'kpi-leads');
    expect(l[i - 1].id).toBe('kpi-sessions');
  });

  it('moves and resizes', () => {
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(nextSize('kpi-sessions', 'quarter')).toBe('half');
    expect(nextSize('kpi-sessions', 'full')).toBe('quarter');
    expect(nextSize('follow-up', 'full')).toBe('full');
  });
});

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
let app: pg.Pool;
let clinic: string;
let userA: string;
let userB: string;

if (url) {
  beforeAll(async () => {
    app = new pg.Pool({ connectionString: url });
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    clinic = (await admin.query(`SELECT id FROM clinics WHERE name LIKE 'Hyperbaric%(Demo)'`)).rows[0].id;
    const members = (await admin.query(`SELECT user_id FROM memberships WHERE clinic_id = $1 ORDER BY user_id LIMIT 2`, [clinic])).rows;
    await admin.end();
    [userA, userB] = members.map((r) => r.user_id);
  });
  afterAll(async () => app?.end());
}

async function asUser<T>(userId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.clinic_id', $1, true), set_config('app.user_id', $2, true)", [clinic, userId]);
    return await fn(c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

d('dashboard layouts are per person (row-level security)', () => {
  it('a staff member can save their own layout but cannot see or write a colleague’s', async () => {
    expect(userB).toBeTruthy();
    await asUser(userA, async (c) => {
      await c.query(`INSERT INTO dashboard_layouts (clinic_id, user_id, layout) VALUES ($1, $2, '[]')`, [clinic, userA]);
      expect((await c.query('SELECT user_id FROM dashboard_layouts')).rows).toEqual([{ user_id: userA }]);
      await c.query('SAVEPOINT s');
      await expect(c.query(`INSERT INTO dashboard_layouts (clinic_id, user_id, layout) VALUES ($1, $2, '[]')`, [clinic, userB])).rejects.toThrow(/row-level security/);
      await c.query('ROLLBACK TO SAVEPOINT s');
      // Switch to the colleague inside the same transaction: they can't see A's row.
      await c.query("SELECT set_config('app.user_id', $1, true)", [userB]);
      expect((await c.query('SELECT 1 FROM dashboard_layouts')).rows).toHaveLength(0);
      expect((await c.query('DELETE FROM dashboard_layouts WHERE user_id = $1', [userA])).rowCount).toBe(0);
    });
  });
});
