/**
 * Automated messages: rules (pure) and the engine against the seeded demo DB.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import type { Db } from '@/lib/db';
import { runAutomations } from '@/lib/messaging/engine';
import { RECIPES, effectiveRecipe, recipeByKey } from '@/lib/messaging/recipes';
import {
  checkSend, complianceFlags, outsideQuietHours, renderTemplate, smsSegments, withMarketingFooter,
} from '@/lib/messaging/rules';

const BNE = 'Australia/Brisbane';
const now = new Date('2026-11-30T03:00:00Z'); // 1 pm Brisbane
const base = {
  channel: 'sms' as const, phoneE164: '+61491570156', email: 'a@example.com',
  marketingConsent: { status: 'granted' as const }, transactionalConsent: { status: null }, lastMarketingAt: null, now,
};

describe('sending rules', () => {
  it('service messages need a contact and no opt-out', () => {
    expect(checkSend({ ...base, purpose: 'transactional', marketingConsent: { status: null } })).toEqual({ ok: true });
    expect(checkSend({ ...base, purpose: 'transactional', phoneE164: null })).toEqual({ ok: false, reason: 'no_mobile' });
    expect(checkSend({ ...base, channel: 'email', purpose: 'transactional', email: null })).toEqual({ ok: false, reason: 'no_email' });
    expect(checkSend({ ...base, purpose: 'transactional', transactionalConsent: { status: 'withdrawn' } })).toEqual({ ok: false, reason: 'opted_out' });
  });

  it('marketing needs consent and respects the weekly cap', () => {
    expect(checkSend({ ...base, purpose: 'marketing' })).toEqual({ ok: true });
    expect(checkSend({ ...base, purpose: 'marketing', marketingConsent: { status: null } })).toEqual({ ok: false, reason: 'no_marketing_consent' });
    expect(checkSend({ ...base, purpose: 'marketing', marketingConsent: { status: 'withdrawn' } })).toEqual({ ok: false, reason: 'opted_out' });
    expect(checkSend({ ...base, purpose: 'marketing', lastMarketingAt: new Date(now.getTime() - 3 * 86400e3) }))
      .toEqual({ ok: false, reason: 'weekly_marketing_cap' });
    expect(checkSend({ ...base, purpose: 'marketing', lastMarketingAt: new Date(now.getTime() - 8 * 86400e3) })).toEqual({ ok: true });
  });

  it('moves sends out of quiet hours (8 pm to 8 am clinic time)', () => {
    expect(outsideQuietHours(now, BNE)).toEqual(now); // 1 pm stays
    expect(outsideQuietHours(new Date('2026-11-30T11:30:00Z'), BNE).toISOString()).toBe('2026-11-30T22:00:00.000Z'); // 9:30 pm → 8 am next day
    expect(outsideQuietHours(new Date('2026-11-30T19:00:00Z'), BNE).toISOString()).toBe('2026-11-30T22:00:00.000Z'); // 5 am → 8 am same day
    // Sydney in daylight saving (UTC+11)
    expect(outsideQuietHours(new Date('2026-12-01T10:00:00Z'), 'Australia/Sydney').toISOString()).toBe('2026-12-01T21:00:00.000Z');
  });

  it('fills merge fields and never leaves {placeholders}', () => {
    expect(renderTemplate('Hi {first_name}, see you {booking_time} at {clinic_name}. {nope}', { first_name: 'Sam', clinic_name: 'Demo Clinic', booking_time: null }))
      .toBe('Hi Sam, see you at Demo Clinic.');
  });

  it('adds the clinic name and opt-out to marketing', () => {
    expect(withMarketingFooter('Hi Sam, come back soon!', 'sms', 'Demo Clinic')).toBe('Hi Sam, come back soon! - Demo Clinic. Reply STOP to opt out.');
    expect(withMarketingFooter('Hi from Demo Clinic. Reply STOP to opt out.', 'sms', 'Demo Clinic')).toBe('Hi from Demo Clinic. Reply STOP to opt out.');
    expect(withMarketingFooter('Hi from Demo Clinic', 'email', 'Demo Clinic')).toContain('Unsubscribe');
  });

  it('counts SMS parts', () => {
    expect(smsSegments('a'.repeat(160))).toBe(1);
    expect(smsSegments('a'.repeat(161))).toBe(2);
    expect(smsSegments('Hi ’ there')).toBe(1);
    expect(smsSegments('’'.repeat(71))).toBe(2);
  });

  it('flags health claims and clinical words', () => {
    expect(complianceFlags('Book your next session here')).toEqual([]);
    expect(complianceFlags('Our oxygen therapy heals injuries, guaranteed')).toEqual(
      expect.arrayContaining(['promises healing', 'guarantees a result', 'mentions injury or procedure']),
    );
  });

  it('ships the 10 recipes, with Fresha duplicates marked', () => {
    expect(RECIPES).toHaveLength(10);
    expect(RECIPES.filter((r) => r.freshaSendsThis).map((r) => r.key).sort()).toEqual(['booking_confirmation', 'reminder', 'review_request', 'win_back']);
    for (const r of RECIPES) expect(complianceFlags(r.defaultBody), r.key).toEqual([]);
    expect(effectiveRecipe(recipeByKey('lead_follow_up')!, { delaysHours: [12] }).delaysHours).toEqual([12]);
  });
});

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
let app: pg.Pool;
let hbot: string;
let cryo: string;

if (url) {
  beforeAll(async () => {
    app = new pg.Pool({ connectionString: url });
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    const rows = (await admin.query(`SELECT id, name FROM clinics WHERE name LIKE '%(Demo)'`)).rows;
    hbot = rows.find((r) => r.name.startsWith('Hyperbaric')).id;
    cryo = rows.find((r) => r.name.startsWith('Northside')).id;
    await admin.end();
  });
  afterAll(async () => app?.end());
}

async function inClinic<T>(clinicId: string, fn: (c: pg.PoolClient, db: Db) => Promise<T>) {
  const c = await app.connect();
  try {
    // One snapshot per test: other test files add enquiries and texts to the same demo
    // clinic in parallel, and under READ COMMITTED those would show up between two runs.
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await c.query("SELECT set_config('app.clinic_id', $1, true)", [clinicId]);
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

d('automation engine (database)', () => {
  it('drafts each message once, and only inside its own clinic', async () => {
    await inClinic(hbot, async (c, db) => {
      await c.query(`UPDATE automations SET enabled = true`);
      const first = await runAutomations(db, hbot);
      expect(first.drafted + first.skipped).toBeGreaterThan(0);
      const second = await runAutomations(db, hbot);
      expect(second.drafted + second.queued + second.skipped).toBe(0);
      const other = (await c.query(`SELECT count(*)::int AS n FROM messages m JOIN clients x ON x.id = m.client_id WHERE x.clinic_id <> $1`, [hbot])).rows[0].n;
      expect(other).toBe(0);
      // Approval mode: nothing is queued to send without a person.
      const queued = (await c.query(`SELECT count(*)::int AS n FROM messages WHERE status = 'queued' AND decided_by IS NULL`)).rows[0].n;
      expect(queued).toBe(0);
    });
  });

  it('skips marketing without consent and logs why', async () => {
    await inClinic(hbot, async (c, db) => {
      await c.query(`UPDATE automations SET enabled = (recipe_key = 'lead_follow_up')`);
      await c.query(`DELETE FROM automation_runs`);
      await c.query(`UPDATE consents SET status = 'withdrawn' WHERE purpose = 'marketing'`);
      const r = await runAutomations(db, hbot);
      expect(r.drafted).toBe(0);
      if (r.skipped > 0) {
        const reasons = (await c.query(`SELECT DISTINCT skipped_reason FROM automation_runs WHERE status = 'skipped'`)).rows.map((x) => x.skipped_reason);
        expect(reasons.every((x: string) => /consent|Opted out|mobile/i.test(x))).toBe(true);
      }
    });
  });

  it('holds booking-based automations when Fresha data has gone stale', async () => {
    await inClinic(hbot, async (c, db) => {
      await c.query(`UPDATE automations SET enabled = true`);
      const later = new Date(Date.now() + 30 * 86400e3);
      const r = await runAutomations(db, hbot, later);
      expect(r.held).toEqual(expect.arrayContaining(['Post-session', 'Win-back']));
    });
  });

  it("another clinic's engine run sees none of this clinic's people", async () => {
    await inClinic(cryo, async (c, db) => {
      await c.query(`INSERT INTO automations (clinic_id, recipe_key, enabled) VALUES ($1, 'post_session', true)`, [cryo]);
      await runAutomations(db, cryo);
      const leaked = (await c.query(`SELECT count(*)::int AS n FROM automation_runs r JOIN clients x ON x.id = r.client_id WHERE x.clinic_id <> $1`, [cryo])).rows[0].n;
      expect(leaked).toBe(0);
    });
  });
});
