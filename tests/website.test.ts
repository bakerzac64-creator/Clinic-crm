/**
 * Website plug-in: form checks (pure) and the enquiry intake against the seeded demo DB.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import type { Db } from '@/lib/db';
import {
  checkFormToken, formToken, MAX_PER_HOUR, MIN_FILL_MS, saveEnquiry, utmFrom, validateEnquiry, type Enquiry,
} from '@/lib/website/intake';

const base: Enquiry = {
  firstName: 'Testy', lastName: 'McTest', phone: '0400 000 001', email: '', interest: 'Hyperbaric session', message: '',
  marketingConsent: false, pageUrl: 'https://clinic.example/first-visit?utm_source=facebook&utm_campaign=spring&x=1', referrer: null, ip: '203.0.113.9',
};

describe('website form checks', () => {
  it('needs a first name and a way to reply', () => {
    expect(validateEnquiry(base)).toBeNull();
    expect(validateEnquiry({ ...base, firstName: ' ' })).toMatch(/first name/);
    expect(validateEnquiry({ ...base, phone: '', email: '' })).toMatch(/mobile number or email/);
    expect(validateEnquiry({ ...base, phone: '12' })).toMatch(/phone/);
    expect(validateEnquiry({ ...base, phone: '', email: 'nope' })).toMatch(/email/);
  });

  it('signs when the form was shown, and refuses forms filled too fast or tampered with', () => {
    const t0 = Date.now();
    const t = formToken('w1', t0);
    expect(checkFormToken('w1', t, t0 + MIN_FILL_MS + 1)).toBe('ok');
    expect(checkFormToken('w1', t, t0 + 500)).toBe('too_fast');
    expect(checkFormToken('w1', t, t0 + 2 * 86400e3)).toBe('expired');
    expect(checkFormToken('w2', t, t0 + 5000)).toBe('bad');
    expect(checkFormToken('w1', `${t0 - 60000}.${t.split('.')[1]}`, t0 + 5000)).toBe('bad');
    expect(checkFormToken('w1', 'junk', t0)).toBe('bad');
  });

  it('keeps utm tags from the page', () => {
    expect(utmFrom(base.pageUrl)).toEqual({ utm_source: 'facebook', utm_campaign: 'spring' });
    expect(utmFrom('not a url')).toEqual({});
  });
});

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
let app: pg.Pool;
let hbot: string;
let widgetId: string;

if (url) {
  beforeAll(async () => {
    app = new pg.Pool({ connectionString: url });
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    hbot = (await admin.query(`SELECT id FROM clinics WHERE name LIKE 'Hyperbaric%(Demo)'`)).rows[0].id;
    widgetId = (await admin.query(`SELECT id FROM web_widgets WHERE clinic_id = $1 AND type = 'form'`, [hbot])).rows[0].id;
    await admin.end();
  });
  afterAll(async () => app?.end());
}

async function inClinic<T>(clinicId: string | null, fn: (c: pg.PoolClient, db: Db) => Promise<T>) {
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

const w = () => ({ clinicId: hbot, clinicName: 'Hyperbaric O2 Health (Demo)', widgetId });

d('website enquiries (database)', () => {
  it('the snippet key resolves without a sign-in, to clinic details only', async () => {
    await inClinic(null, async (c) => {
      const key = (await c.query(`SELECT count(*)::int AS n FROM web_widgets`)).rows[0].n;
      expect(key).toBe(0); // the table itself is invisible without a clinic
      const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
      await admin.connect();
      const pk = (await admin.query(`SELECT public_key FROM web_widgets WHERE id = $1`, [widgetId])).rows[0].public_key;
      await admin.end();
      const row = (await c.query(`SELECT * FROM widget_by_key($1)`, [pk])).rows[0];
      expect(row.clinic_id).toBe(hbot);
      expect(Object.keys(row).sort()).toEqual(['booking_url', 'clinic_id', 'clinic_name', 'settings', 'widget_id']);
      expect((await c.query(`SELECT * FROM widget_by_key('nope')`)).rows).toHaveLength(0);
    });
  });

  it('a new enquiry makes a client, a lead in the first stage, consent and a task', async () => {
    await inClinic(hbot, async (c, db) => {
      const r = await saveEnquiry(db, w(), { ...base, email: 'testy.web@example.com', marketingConsent: true, message: 'Is there parking?' });
      expect(r).toMatchObject({ ok: true, existing: false });
      if (!r.ok) return;
      const lead = (await c.query(`SELECT l.source, ps.position FROM leads l JOIN pipeline_stages ps ON ps.id = l.pipeline_stage_id WHERE l.id = $1`, [r.leadId])).rows[0];
      expect(lead.source).toBe('Website form');
      expect(lead.position).toBe((await c.query(`SELECT min(position) AS p FROM pipeline_stages`)).rows[0].p);
      const consents = (await c.query(`SELECT channel, captured_via, wording_shown FROM consents WHERE client_id = $1 ORDER BY channel`, [r.clientId])).rows;
      expect(consents.map((x) => x.channel)).toEqual(['email', 'sms']);
      expect(consents[0].captured_via).toBe('form');
      expect(consents[0].wording_shown).toMatch(/opt out/);
      const task = (await c.query(`SELECT title FROM tasks WHERE client_id = $1`, [r.clientId])).rows[0].title;
      expect(task).toContain('Is there parking?');
      const sub = (await c.query(`SELECT utm, ip_hash FROM form_submissions WHERE client_id = $1`, [r.clientId])).rows[0];
      expect(sub.utm).toEqual({ utm_source: 'facebook', utm_campaign: 'spring' });
      expect(sub.ip_hash).not.toContain('203.0.113.9');
    });
  });

  it('keeps "how did you hear about us" as the client source, and only real answers', async () => {
    await inClinic(hbot, async (c, db) => {
      const a = await saveEnquiry(db, w(), { ...base, ip: '203.0.113.30', phone: '0400 000 301', heardFrom: 'Friend or family' });
      const b = await saveEnquiry(db, w(), { ...base, ip: '203.0.113.31', phone: '0400 000 302', heardFrom: '<script>' });
      if (!a.ok || !b.ok) throw new Error('not saved');
      const src = async (id: string) => (await c.query(`SELECT source FROM clients WHERE id = $1`, [id])).rows[0].source;
      expect(await src(a.clientId)).toBe('Friend or family');
      expect(await src(b.clientId)).toBe('Website');
      // A later answer fills in a client who was never asked, without overwriting a real answer.
      await saveEnquiry(db, w(), { ...base, ip: '203.0.113.32', phone: '0400 000 302', heardFrom: 'Google' });
      await saveEnquiry(db, w(), { ...base, ip: '203.0.113.33', phone: '0400 000 301', heardFrom: 'Google' });
      expect(await src(b.clientId)).toBe('Google');
      expect(await src(a.clientId)).toBe('Friend or family');
      // Every answer is kept on its submission (all in one transaction here, so same created_at; compare as a set).
      const subs = (await c.query(`SELECT array_agg(payload->>'heard_from' ORDER BY payload->>'heard_from') AS h FROM form_submissions WHERE client_id = $1`, [a.clientId])).rows[0];
      expect(subs.h).toEqual(['Friend or family', 'Google']);
    });
  });

  it('a repeat enquiry reuses the client and their open lead', async () => {
    await inClinic(hbot, async (c, db) => {
      const a = await saveEnquiry(db, w(), { ...base, ip: '203.0.113.10' });
      const b = await saveEnquiry(db, w(), { ...base, ip: '203.0.113.11', email: 'second@example.com' });
      expect(a.ok && b.ok).toBe(true);
      if (!a.ok || !b.ok) return;
      expect(b.clientId).toBe(a.clientId);
      expect(b.existing).toBe(true);
      expect(b.leadId).toBeNull();
      const n = (await c.query(`SELECT count(*)::int AS n FROM leads WHERE client_id = $1`, [a.clientId])).rows[0].n;
      expect(n).toBe(1);
      // Gaps are filled; nothing already there is overwritten.
      expect((await c.query(`SELECT email FROM clients WHERE id = $1`, [a.clientId])).rows[0].email).toBe('second@example.com');
    });
  });

  it('drops a message that reads as health details, and limits repeat senders', async () => {
    await inClinic(hbot, async (c, db) => {
      const r = await saveEnquiry(db, w(), { ...base, ip: '203.0.113.20', message: 'I had knee surgery and my diagnosis is arthritis' });
      expect(r.ok).toBe(true);
      const p = (await c.query(`SELECT payload FROM form_submissions WHERE ip_hash IS NOT NULL ORDER BY created_at DESC LIMIT 1`)).rows[0].payload;
      expect(p.message).toBeNull();
      expect(p.message_removed).toBe(true);
      for (let i = 1; i < MAX_PER_HOUR; i++) await saveEnquiry(db, w(), { ...base, ip: '203.0.113.20', phone: `0400 000 1${10 + i}` });
      const over = await saveEnquiry(db, w(), { ...base, ip: '203.0.113.20', phone: '0400 000 199' });
      expect(over).toMatchObject({ ok: false });
    });
  });
});
