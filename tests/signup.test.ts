/**
 * Self-serve signup, plans and the founder console.
 * The database part needs a migrated + seeded DATABASE_URL and is skipped without one.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import { monthlyValueCents, PLANS, priceCents } from '@/lib/billing/plans';
import { autoTodos, health, metrics, setupDone, type FounderClinic } from '@/lib/founder';
import { createClinic, founderSignupEmail, looksLikeGpPractice, plausiblePhone, validateSignup } from '@/lib/signup';
import { CLINIC_TYPES, terms } from '@/lib/terms';
import type { Db } from '@/lib/db';

const good = {
  owner_name: 'Riley Tan', email: 'Riley@Example.com', password: 'long-enough-pw', confirm: 'long-enough-pw',
  clinic_name: 'Coastal  Physio Co', clinic_type: 'physio', space_word: '', booking_system: 'cliniko',
  timezone: 'Australia/Brisbane', phone: '0412 345 678', plan: 'growth', cycle: 'annual', source: 'instagram', agree: 'on',
};

describe('signup form', () => {
  it('accepts a complete form and tidies it', () => {
    const r = validateSignup(good);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.input).toMatchObject({ email: 'riley@example.com', clinicName: 'Coastal Physio Co', spaceWord: 'room', plan: 'growth', cycle: 'annual', source: 'instagram' });
  });

  it('picks the booking word from the clinic type when left blank', () => {
    const r = validateSignup({ ...good, clinic_type: 'recovery' });
    expect(r.ok && r.input.spaceWord).toBe('chamber');
  });

  it('turns away GP and medical practices', () => {
    expect(looksLikeGpPractice('Northside Family Practice')).toBe(true);
    expect(looksLikeGpPractice('Bowen Hills Medical Centre')).toBe(true);
    expect(looksLikeGpPractice('Align GP Clinic')).toBe(true);
    expect(looksLikeGpPractice('Coastal Physio Co')).toBe(false);
    const r = validateSignup({ ...good, clinic_name: 'Smith Street Medical Centre' });
    expect(r.ok).toBe(false);
  });

  it('refuses bad input with a plain reason', () => {
    const bad: [Partial<typeof good>, RegExp][] = [
      [{ email: 'nope' }, /email/],
      [{ confirm: 'different-pw-1' }, /match/],
      [{ password: 'short', confirm: 'short' }, /characters/],
      [{ clinic_type: 'gp' }, /kind of clinic/],
      [{ booking_system: 'paper' }, /booking system/],
      [{ phone: '12' }, /phone/],
      [{ plan: 'platinum' }, /plan/],
      [{ agree: '' }, /terms/],
      [{ timezone: 'Europe/London' }, /state/],
    ];
    for (const [patch, msg] of bad) {
      const r = validateSignup({ ...good, ...patch } as Record<string, string>);
      expect(r.ok, JSON.stringify(patch)).toBe(false);
      if (!r.ok) expect(r.error).toMatch(msg);
    }
  });

  it('unknown sources become "other", missing ones "website"', () => {
    const a = validateSignup({ ...good, source: 'tiktok' });
    const b = validateSignup({ ...good, source: '' });
    expect(a.ok && a.input.source).toBe('other');
    expect(b.ok && b.input.source).toBe('website');
  });

  it('phones', () => {
    expect(plausiblePhone('0412 345 678')).toBe(true);
    expect(plausiblePhone('+61 7 5555 1234')).toBe(true);
    expect(plausiblePhone('(07) 5555 1234')).toBe(true);
    expect(plausiblePhone('call me')).toBe(false);
  });

  it('founder email has what is needed to call them, and a console link', () => {
    const r = validateSignup(good);
    if (!r.ok) throw new Error('bad fixture');
    const e = founderSignupEmail({ input: r.input, clinicId: 'abc', trialEnds: new Date('2027-01-11T00:00:00Z'), baseUrl: 'https://app.example', typeLabel: 'Physiotherapy', bookingLabel: 'Cliniko', sourceLabel: 'Instagram', planLabel: 'Growth' });
    expect(e.subject).toContain('Coastal Physio Co');
    expect(e.body).toContain('0412 345 678');
    expect(e.body).toContain('https://app.example/admin/clinics/abc');
    expect(e.body).toContain('annual');
  });
});

describe('plans and wording', () => {
  it('annual is 10 months for 12; MRR spreads it', () => {
    expect(priceCents('growth', 'monthly')).toBe(34900);
    expect(priceCents('growth', 'annual')).toBe(349000);
    expect(monthlyValueCents({ price_cents: 349000, billing_cycle: 'annual' })).toBe(29083);
  });
  it('every clinic type has a booking word', () => {
    for (const t of CLINIC_TYPES) expect(terms(t.space).space).toBe(t.space);
    expect(terms('nonsense')).toEqual({ space: 'room', spaces: 'rooms', Space: 'Room', Spaces: 'Rooms' });
    expect(terms('bed').Spaces).toBe('Beds');
  });
});

const NOW = new Date('2026-12-11T00:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
function clinic(p: Partial<FounderClinic>): FounderClinic {
  return {
    clinic_id: p.name ?? 'x', name: 'Clinic', clinic_type: 'physio', booking_system: 'cliniko', signup_source: 'website', contact_phone: '0412 345 678',
    clinic_status: 'trial', created_at: daysAgo(10), owner_name: 'Sam', owner_email: 's@example.com', owner_mfa: true,
    tier: 'growth', billing_cycle: 'monthly', price_cents: 34900, sub_status: 'trialing', trial_ends_at: daysAgo(-20), paid_since: null,
    card_on_file: false, cancelled_at: null, cancel_reason: null, staff_count: 1, client_count: 0, bookings_30d: 0, leads_30d: 0,
    messages_sent_30d: 0, last_login_at: daysAgo(1), last_booking_data_at: daysAgo(0), booking_connected: true, payments_linked: false,
    texts_on: true, website_form_live: false, email_ready: false, last_contact_at: daysAgo(5), notes_count: 1, ...p,
  };
}

describe('founder console sums', () => {
  it('MRR counts paying clinics only, annual spread over 12; churn over 30 days', () => {
    const rows = [
      clinic({ name: 'A', sub_status: 'active', paid_since: daysAgo(60) }),
      clinic({ name: 'B', sub_status: 'active', billing_cycle: 'annual', price_cents: 249000, paid_since: daysAgo(60) }),
      clinic({ name: 'C', sub_status: 'trialing' }),
      clinic({ name: 'D', sub_status: 'comped', price_cents: 0 }),
      clinic({ name: 'E', sub_status: 'cancelled', cancelled_at: daysAgo(5), paid_since: daysAgo(90) }),
      clinic({ name: 'F', sub_status: 'past_due', paid_since: daysAgo(40) }),
    ];
    const m = metrics(rows, NOW);
    expect(m.mrrCents).toBe(34900 + 20750 + 34900);
    expect(m.arrCents).toBe(m.mrrCents * 12);
    expect(m.paying).toBe(3);
    expect(m.trials).toBe(1);
    expect(m.trialMrrCents).toBe(34900);
    expect(m.comped).toBe(1);
    expect(m.churned30d).toBe(1);
    expect(m.churnRate30d).toBeCloseTo(1 / 4);
  });

  it('a brand-new signup nobody has called is the first to-do', () => {
    const rows = [clinic({ name: 'Old', created_at: daysAgo(40) }), clinic({ name: 'New', created_at: NOW, last_contact_at: null })];
    const t = autoTodos(rows, NOW);
    expect(t[0]).toMatchObject({ clinic: 'New', priority: 1 });
    expect(t[0].text).toMatch(/New signup today: call Sam on 0412 345 678/);
  });

  it('nudges for trials ending without a card, stalled set-up and silence', () => {
    const t = autoTodos([
      clinic({ name: 'Ending', trial_ends_at: daysAgo(-2) }),
      clinic({ name: 'Ending but carded', trial_ends_at: daysAgo(-2), card_on_file: true }),
      clinic({ name: 'Stalled', booking_connected: false, created_at: daysAgo(5) }),
      clinic({ name: 'Silent', last_login_at: daysAgo(15) }),
      clinic({ name: 'Feed', last_booking_data_at: daysAgo(6) }),
      clinic({ name: 'Gone', sub_status: 'cancelled' }),
    ], NOW).map((x) => `${x.clinic}: ${x.text}`);
    expect(t.some((x) => x.startsWith('Ending: Free month ends in 2 days'))).toBe(true);
    expect(t.some((x) => x.startsWith('Ending but carded'))).toBe(false);
    expect(t.some((x) => x.startsWith('Stalled: Booking system (cliniko) not connected'))).toBe(true);
    expect(t.some((x) => x.startsWith('Silent: Nobody has signed in for 15 days'))).toBe(true);
    expect(t.some((x) => x.startsWith('Feed: Booking data stopped 6 days ago'))).toBe(true);
    expect(t.some((x) => x.startsWith('Gone'))).toBe(false);
  });

  it('health colours', () => {
    expect(health(clinic({}), NOW).level).toBe('green');
    expect(health(clinic({ sub_status: 'past_due' }), NOW).level).toBe('red');
    expect(health(clinic({ last_login_at: null, created_at: daysAgo(4) }), NOW).level).toBe('red');
    expect(health(clinic({ booking_connected: false, created_at: daysAgo(4) }), NOW).level).toBe('amber');
    expect(setupDone(clinic({}))).toEqual([true, true, false, true, false]);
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
const asDb = (c: pg.PoolClient): Db => ({
  query: async (sql, params) => (await c.query(sql, params)).rows,
  one: async (sql, params) => (await c.query(sql, params)).rows[0] ?? null,
});
const setCtx = (c: pg.PoolClient, clinic: string | null, user: string | null = null) =>
  c.query("SELECT set_config('app.clinic_id', $1, true), set_config('app.user_id', $2, true)", [clinic ?? '', user ?? '']);

d('signup and founder console (database)', () => {
  it('plan prices in SQL match the app', async () => {
    const c = await app.connect();
    try {
      for (const p of PLANS) for (const cy of ['monthly', 'annual'] as const) {
        const r = await c.query('SELECT plan_price_cents($1, $2) AS v', [p.key, cy]);
        expect(r.rows[0].v, `${p.key} ${cy}`).toBe(priceCents(p.key, cy));
      }
    } finally { c.release(); }
  });

  it('a signup creates its clinic, owner, trial and defaults as crm_app, and only that clinic can see them', async () => {
    await tx(async (c) => {
      await setCtx(c, null);
      const v = validateSignup({ ...good, email: `signup-test-${Date.now()}@example.com` });
      if (!v.ok) throw new Error(v.error);
      const r = await createClinic(asDb(c), v.input, 'not-a-real-hash', null);
      expect(r).not.toBeNull();
      const { clinicId } = r!;
      const sub = (await c.query('SELECT tier, billing_cycle, price_cents, status, trial_ends_at FROM subscriptions')).rows;
      expect(sub).toHaveLength(1);
      expect(sub[0]).toMatchObject({ tier: 'growth', billing_cycle: 'annual', price_cents: 349000, status: 'trialing' });
      const days = (new Date(sub[0].trial_ends_at).getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(27);
      expect(days).toBeLessThan(32);
      const cl = (await c.query('SELECT clinic_type, space_word, booking_system, signup_source, status FROM clinics WHERE id = $1', [clinicId])).rows[0];
      expect(cl).toMatchObject({ clinic_type: 'physio', space_word: 'room', booking_system: 'cliniko', signup_source: 'instagram', status: 'trial' });
      expect((await c.query(`SELECT role FROM memberships`)).rows).toEqual([{ role: 'owner' }]);
      expect((await c.query('SELECT count(*)::int AS n FROM pipeline_stages')).rows[0].n).toBe(6);
      const autos = (await c.query('SELECT recipe_key, enabled, approval_mode FROM automations ORDER BY recipe_key')).rows;
      expect(autos).toHaveLength(10);
      expect(autos.every((a) => a.approval_mode)).toBe(true);
      expect(autos.find((a) => a.recipe_key === 'reminder')!.enabled).toBe(false); // their booking system sends reminders

      // A second signup with the same email is refused.
      expect(await createClinic(asDb(c), v.input, 'x', null)).toBeNull();

      // Another clinic can't see the new subscription.
      await setCtx(c, cryo);
      expect((await c.query('SELECT count(*)::int AS n FROM subscriptions WHERE clinic_id = $1', [clinicId])).rows[0].n).toBe(0);
    });
  });

  it('the app role still cannot insert clinics or write subscriptions directly, nor touch founder tables', async () => {
    for (const sql of [
      `INSERT INTO clinics (name) VALUES ('Sneaky')`,
      `UPDATE subscriptions SET price_cents = 1`,
      `SELECT * FROM founder_notes`,
      `SELECT * FROM founder_tasks`,
      `SELECT * FROM platform_founder_clinics()`,
    ]) {
      await tx(async (c) => {
        await setCtx(c, hbot);
        await expect(c.query(sql), sql).rejects.toThrow(/permission denied|row-level security/);
      });
    }
  });

  it('a clinic changes plan only at the database price, and only its own', async () => {
    await tx(async (c) => {
      await setCtx(c, cryo);
      await c.query(`SELECT clinic_choose_plan('pro', 'annual')`);
      expect((await c.query('SELECT tier, price_cents FROM subscriptions')).rows[0]).toEqual({ tier: 'pro', price_cents: 549000 });
      await c.query('SAVEPOINT s');
      await expect(c.query(`SELECT clinic_choose_plan('pro', 'weekly')`)).rejects.toThrow(/bad_plan/);
      await c.query('ROLLBACK TO SAVEPOINT s');
      await setCtx(c, hbot);
      await c.query(`SELECT clinic_choose_plan('starter', 'monthly')`);
      expect((await c.query('SELECT status, price_cents FROM subscriptions')).rows[0]).toEqual({ status: 'comped', price_cents: 0 }); // comped stays comped
    });
  });

  it('the founder console role reads clinic rows, owners and counts, but no client table', async () => {
    await tx(async (c) => {
      await c.query('SET LOCAL ROLE crm_platform');
      const rows = (await c.query('SELECT * FROM platform_founder_clinics()')).rows;
      expect(rows.length).toBeGreaterThanOrEqual(2);
      const h = rows.find((r) => r.clinic_id === hbot);
      expect(h.owner_email).toBe('owner@hbot.demo');
      expect(h.bookings_30d).toBeGreaterThan(0);
      // Nothing in the row is a client's personal detail.
      expect(Object.keys(h).some((k) => /^client_(name|email|phone)|first_name|last_name/.test(k))).toBe(false);
      await c.query(`INSERT INTO founder_notes (clinic_id, kind, body) VALUES ($1, 'call', 'test')`, [hbot]);
      await c.query(`INSERT INTO founder_tasks (clinic_id, title) VALUES ($1, 'test')`, [hbot]);
      await c.query(`UPDATE subscriptions SET card_on_file = true WHERE clinic_id = $1`, [hbot]);
      for (const sql of ['SELECT * FROM clients LIMIT 1', 'SELECT * FROM messages LIMIT 1', 'SELECT * FROM bookings LIMIT 1', 'SELECT * FROM payments LIMIT 1']) {
        await c.query('SAVEPOINT s');
        await expect(c.query(sql), sql).rejects.toThrow(/permission denied/);
        await c.query('ROLLBACK TO SAVEPOINT s');
      }
    });
  });
});
