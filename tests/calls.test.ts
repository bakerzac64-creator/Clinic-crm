/**
 * Calls about an enquiry (possibly by an AI assistant): consent from the website form,
 * staff opt-outs, the "can call" status and allowed calling hours.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import { CALL_CONSENT_WORDING, CALL_STATUS_SQL, callStatus, recordCallConsent, withinCallingHours } from '@/lib/calls';
import type { Db } from '@/lib/db';
import { saveEnquiry, validateEnquiry, type Enquiry } from '@/lib/website/intake';

const BNE = 'Australia/Brisbane'; // UTC+10, no daylight saving
const at = (local: string) => new Date(`${local}+10:00`);

describe('calling hours (ACMA telemarketing standard)', () => {
  it('weekdays 9am to 8pm, Saturday 9am to 5pm', () => {
    expect(withinCallingHours(at('2026-12-02T08:59:00'), BNE)).toBe(false); // Wednesday
    expect(withinCallingHours(at('2026-12-02T09:00:00'), BNE)).toBe(true);
    expect(withinCallingHours(at('2026-12-02T19:59:00'), BNE)).toBe(true);
    expect(withinCallingHours(at('2026-12-02T20:00:00'), BNE)).toBe(false);
    expect(withinCallingHours(at('2026-12-05T16:59:00'), BNE)).toBe(true); // Saturday
    expect(withinCallingHours(at('2026-12-05T17:00:00'), BNE)).toBe(false);
  });

  it('never Sunday or a national public holiday', () => {
    expect(withinCallingHours(at('2026-12-06T11:00:00'), BNE)).toBe(false); // Sunday
    expect(withinCallingHours(at('2026-12-25T11:00:00'), BNE)).toBe(false); // Christmas (Friday)
    expect(withinCallingHours(at('2027-01-26T11:00:00'), BNE)).toBe(false); // Australia Day
    expect(withinCallingHours(at('2027-03-26T11:00:00'), BNE)).toBe(false); // Good Friday 2027
    expect(withinCallingHours(at('2027-03-29T11:00:00'), BNE)).toBe(false); // Easter Monday 2027
    expect(withinCallingHours(at('2027-03-30T11:00:00'), BNE)).toBe(true);
  });

  it('uses the clinic’s own time zone', () => {
    // 8:30pm in Brisbane is 6:30pm in Perth.
    const t = at('2026-12-02T20:30:00');
    expect(withinCallingHours(t, BNE)).toBe(false);
    expect(withinCallingHours(t, 'Australia/Perth')).toBe(true);
  });
});

describe('call status', () => {
  it('needs a yes and a mobile; an opt-out wins', () => {
    expect(callStatus(null, true)).toBe('not_asked');
    expect(callStatus({ status: 'granted' }, true)).toBe('can_call');
    expect(callStatus({ status: 'granted' }, false)).toBe('no_mobile');
    expect(callStatus({ status: 'withdrawn' }, true)).toBe('opted_out');
  });

  it('the wording says it may be an AI and that they can say no', () => {
    expect(CALL_CONSENT_WORDING('Test Clinic')).toMatch(/Test Clinic.*AI assistant.*ask for a person.*say no/);
  });
});

const base: Enquiry = {
  firstName: 'Callie', lastName: 'Test', phone: '0400 000 801', email: '', interest: '', message: '',
  marketingConsent: false, pageUrl: null, referrer: null, ip: null,
};

describe('call consent on the form', () => {
  it('needs a mobile when the call box is ticked', () => {
    expect(validateEnquiry({ ...base, callConsent: true })).toBeNull();
    expect(validateEnquiry({ ...base, phone: '', email: 'a@example.com', callConsent: true })).toMatch(/mobile/);
    expect(validateEnquiry({ ...base, phone: '', email: 'a@example.com' })).toBeNull();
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

async function inClinic<T>(fn: (c: pg.PoolClient, db: Db) => Promise<T>) {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.clinic_id', $1, true)", [hbot]);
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
const statusOf = async (c: pg.PoolClient, id: string) =>
  (await c.query(`SELECT ${CALL_STATUS_SQL} AS s FROM clients c WHERE c.id = $1`, [id])).rows[0].s;

d('call consent (database)', () => {
  it('a ticked box stores the exact wording and time; an unticked one stores nothing', async () => {
    await inClinic(async (c, db) => {
      const yes = await saveEnquiry(db, w(), { ...base, callConsent: true });
      const no = await saveEnquiry(db, w(), { ...base, phone: '0400 000 802' });
      if (!yes.ok || !no.ok) throw new Error('not saved');
      const rows = (await c.query(`SELECT status, wording_shown, captured_via, captured_at FROM consents WHERE client_id = $1 AND channel = 'phone'`, [yes.clientId])).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'granted', captured_via: 'form', wording_shown: CALL_CONSENT_WORDING('Hyperbaric O2 Health (Demo)') });
      expect(rows[0].captured_at).toBeInstanceOf(Date);
      const snap = (await c.query(`SELECT consent_snapshot FROM form_submissions WHERE client_id = $1`, [yes.clientId])).rows[0].consent_snapshot;
      expect(snap).toMatchObject({ call: true, call_wording: CALL_CONSENT_WORDING('Hyperbaric O2 Health (Demo)') });
      expect(await statusOf(c, yes.clientId)).toBe('can_call');
      expect(await statusOf(c, no.clientId)).toBe('not_asked');
    });
  });

  it('an opt-out stops calls, and an unticked repeat enquiry leaves it in place', async () => {
    await inClinic(async (c, db) => {
      const r = await saveEnquiry(db, w(), { ...base, phone: '0400 000 803', callConsent: true });
      if (!r.ok) throw new Error('not saved');
      await recordCallConsent(db, { clinicId: hbot, clientId: r.clientId, granted: false, wording: 'Recorded by staff: asked not to be called', via: 'staff' });
      expect(await statusOf(c, r.clientId)).toBe('opted_out');
      // A repeat enquiry without the tick leaves the opt-out in place.
      await saveEnquiry(db, w(), { ...base, phone: '0400 000 803' });
      expect(await statusOf(c, r.clientId)).toBe('opted_out');
    });
  });

  it('phone consent can only be about the enquiry, never marketing', async () => {
    await inClinic(async (c) => {
      const id = (await c.query(`SELECT id FROM clients LIMIT 1`)).rows[0].id;
      await expect(c.query(
        `INSERT INTO consents (clinic_id, client_id, channel, purpose, status, captured_via) VALUES ($1, $2, 'phone', 'marketing', 'granted', 'form')`,
        [hbot, id],
      )).rejects.toThrow(/consents_phone_purpose_check/);
    });
  });
});
