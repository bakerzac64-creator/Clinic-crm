/**
 * Text campaigns: the per-recipient rules (pure), then the whole flow against
 * the seeded demo DB in test mode. Each scenario books its own new service, so
 * its audience is only the clients the test created.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import { pool, withTenant, type Db } from '@/lib/db';
import {
  audienceSql, checkRecipient, estimate, parseAudience, personalise, unknownMergeFields, PRICE_PER_CREDIT_CENTS,
} from '@/lib/campaigns/audience';
import { cancelCampaign, loadCampaign, preview, queueCampaign, results, sendDue, withinSendingHours, wordingProblems } from '@/lib/campaigns/engine';
import { zonedTimeToUtc, utcToZonedParts } from '@/lib/fresha/parse-utils';
import { storeInbound, type Deps } from '@/lib/textback/engine';
import { testSender } from '@/lib/textback/sms';

const NOW = new Date('2026-12-08T00:00:00Z'); // 10 am Brisbane
const consent = (status: 'granted' | 'withdrawn' | null) => ({ status });

describe('who may get a campaign text', () => {
  const ok = { phoneE164: '+61491570006', marketingConsent: consent('granted'), otherSmsConsent: consent(null), lastMarketingAt: null };

  it('needs marketing consent, no opt-out, an AU mobile and no marketing text this week', () => {
    expect(checkRecipient(ok, NOW)).toEqual({ ok: true });
    expect(checkRecipient({ ...ok, phoneE164: null }, NOW)).toEqual({ ok: false, reason: 'no_mobile' });
    expect(checkRecipient({ ...ok, marketingConsent: consent(null) }, NOW)).toEqual({ ok: false, reason: 'no_marketing_consent' });
    expect(checkRecipient({ ...ok, marketingConsent: consent('withdrawn') }, NOW)).toEqual({ ok: false, reason: 'opted_out' });
    expect(checkRecipient({ ...ok, otherSmsConsent: consent('withdrawn') }, NOW)).toEqual({ ok: false, reason: 'opted_out' });
    expect(checkRecipient({ ...ok, lastMarketingAt: new Date(NOW.getTime() - 2 * 86400e3) }, NOW)).toEqual({ ok: false, reason: 'weekly_marketing_cap' });
    expect(checkRecipient({ ...ok, lastMarketingAt: new Date(NOW.getTime() - 8 * 86400e3) }, NOW)).toEqual({ ok: true });
    expect(checkRecipient({ ...ok, phoneE164: '+61730001234' }, NOW)).toEqual({ ok: false, reason: 'not_au_mobile' });
  });

  it('every text names the clinic and offers STOP; cost counts every part', () => {
    const t = personalise('Hi {first_name}, Saturday sessions are open. Book at {booking_link}', { firstName: 'Sam', clinicName: 'Calm Float', bookingUrl: 'https://x.example/b' });
    expect(t).toBe('Hi Sam, Saturday sessions are open. Book at https://x.example/b - Calm Float. Reply STOP to opt out.');
    expect(personalise('Calm Float has news. Reply STOP to opt out.', { firstName: 'Sam', clinicName: 'Calm Float', bookingUrl: null })).toBe('Calm Float has news. Reply STOP to opt out.');
    expect(estimate(['a'.repeat(160), 'b'.repeat(161)])).toEqual({ credits: 3, cents: 3 * PRICE_PER_CREDIT_CENTS });
    // Curly quotes from a phone keyboard don't turn the text into (twice as expensive) Unicode.
    const curly = personalise('We’re open “late” on Friday – see you…', { firstName: 'Sam', clinicName: 'Calm Float', bookingUrl: null });
    expect(curly).toBe('We\'re open "late" on Friday - see you... - Calm Float. Reply STOP to opt out.');
    expect(estimate([curly]).credits).toBe(1);
  });

  it('refuses health claims and unknown merge fields', () => {
    expect(unknownMergeFields('Hi {first_name} {surname}')).toEqual(['surname']);
    expect(wordingProblems('Hi', 'Hi – X Reply STOP to opt out.', true)).toEqual([]);
    expect(wordingProblems('This will cure your pain', 'This will cure your pain', true)[0]).toMatch(/promises a cure/);
    expect(wordingProblems('Book: {booking_link}', 'Book:', false)[0]).toMatch(/booking link/);
    expect(wordingProblems('  ', '', true)[0]).toMatch(/Write the message/);
  });

  it('reads audiences safely and only sends 8 am to 8 pm', () => {
    expect(parseAudience({ kind: 'lapsed', days: 3 })).toEqual({ kind: 'lapsed', days: 60 });
    expect(parseAudience({ kind: 'nope' })).toEqual({ kind: 'all' });
    expect(parseAudience({ kind: 'service', serviceId: "x'; drop table" })).toEqual({ kind: 'service', serviceId: undefined });
    expect(audienceSql({ kind: 'service' }).sql).toMatch(/AND FALSE$/);
    expect(withinSendingHours(NOW, 'Australia/Brisbane')).toBe(true);
    expect(withinSendingHours(new Date('2026-12-08T11:00:00Z'), 'Australia/Brisbane')).toBe(false); // 9 pm
  });
});

loadEnv();

describe('sending a campaign (demo clinic, test mode)', () => {
  let hbot: string;
  let owner: string;
  let tz: string;
  let base: Date; // tomorrow 10 am clinic time
  const asClinic = <T,>(fn: (db: Db) => Promise<T>) => withTenant({ clinicId: hbot, userId: null }, fn);
  const deps = (): Deps => ({ withDb: asClinic, ai: null, sender: testSender });
  const rnd = () => `+614915${String(Math.floor(Math.random() * 1e5)).padStart(5, '0')}`;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    const c = (await admin.query(`SELECT id, timezone FROM clinics WHERE name LIKE 'Hyperbaric%(Demo)'`)).rows[0];
    hbot = c.id;
    tz = c.timezone;
    owner = (await admin.query(`SELECT user_id FROM memberships WHERE clinic_id = $1 AND role = 'owner' LIMIT 1`, [hbot])).rows[0].user_id;
    await admin.end();
    const z = utcToZonedParts(new Date(Date.now() + 86400e3), tz);
    base = zonedTimeToUtc(z.y, z.m, z.d, 10, 0, tz);
  });
  afterAll(async () => pool().end());

  /** A new service and one client per spec, all booked for it. */
  async function group(specs: { name: string; phone?: string | null; marketing?: 'granted' | 'withdrawn'; other?: 'withdrawn'; marketingDaysAgo?: number }[]) {
    return asClinic(async (db) => {
      const svc = (await db.one<{ id: string }>(
        `INSERT INTO services (clinic_id, name, duration_min, price_cents) VALUES ($1, $2, 60, 5000) RETURNING id`, [hbot, `Test ${Math.random()}`],
      ))!.id;
      const ids: Record<string, string> = {};
      for (const s of specs) {
        const phone = s.phone === undefined ? rnd() : s.phone;
        const id = (await db.one<{ id: string }>(`INSERT INTO clients (clinic_id, first_name, phone_e164) VALUES ($1, $2, $3) RETURNING id`, [hbot, s.name, phone]))!.id;
        ids[s.name] = id;
        await db.query(
          `INSERT INTO bookings (clinic_id, client_id, service_id, starts_at, ends_at, status) VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz + interval '1 hour', 'completed')`,
          [hbot, id, svc, new Date(base.getTime() - 1000 * 86400e3)], // long ago, so no automation picks these clients up,
        );
        if (s.marketing) {
          await db.query(`INSERT INTO consents (clinic_id, client_id, channel, purpose, status, captured_via) VALUES ($1, $2, 'sms', 'marketing', $3, 'verbal')`, [hbot, id, s.marketing]);
        }
        if (s.other) {
          await db.query(`INSERT INTO consents (clinic_id, client_id, channel, purpose, status, captured_via) VALUES ($1, $2, 'sms', 'transactional', 'withdrawn', 'sms_reply')`, [hbot, id]);
        }
        if (s.marketingDaysAgo) {
          await db.query(
            `INSERT INTO messages (clinic_id, client_id, channel, direction, body, purpose, status, sent_at) VALUES ($1, $2, 'sms', 'out', 'Earlier offer', 'marketing', 'sent', $3)`,
            [hbot, id, new Date(base.getTime() - s.marketingDaysAgo * 86400e3)],
          );
        }
      }
      const campaign = (await db.one<{ id: string }>(
        `INSERT INTO campaigns (clinic_id, name, body, audience, created_by) VALUES ($1, 'Test', 'Hi {first_name}, Saturday sessions are open this month.', $2, $3) RETURNING id`,
        [hbot, JSON.stringify({ kind: 'service', serviceId: svc }), owner],
      ))!.id;
      return { svc, ids, campaign };
    });
  }

  it('previews, queues once, and sends only to people who agreed', async () => {
    const g = await group([
      { name: 'Ava', marketing: 'granted' },
      { name: 'Ben', marketing: 'granted' },
      { name: 'Cal' },
      { name: 'Dee', marketing: 'granted', other: 'withdrawn' },
      { name: 'Eli', marketing: 'granted', phone: '+61730001234' },
      { name: 'Fay', marketing: 'granted', marketingDaysAgo: 2 },
      { name: 'Gus', marketing: 'granted', phone: null },
    ]);
    const p = await asClinic(async (db) => preview(db, (await loadCampaign(db, g.campaign))!, base));
    expect(p.matched).toBe(7);
    expect(p.recipients.map((r) => r.firstName)).toEqual(['Ava', 'Ben']);
    expect(p.skipped).toEqual({ no_marketing_consent: 1, opted_out: 1, not_au_mobile: 1, weekly_marketing_cap: 1, no_mobile: 1 });
    expect(p.sample).toMatch(/^Hi Ava, Saturday sessions are open this month\. - Hyperbaric O2 Health.* Reply STOP to opt out\.$/);
    expect(p.credits).toBe(2);

    const wrong = await asClinic((db) => queueCampaign(db, { clinicId: hbot, campaignId: g.campaign, userId: owner, sendAt: base, expected: 5, now: base }));
    expect(wrong).toMatchObject({ ok: false, error: expect.stringMatching(/changed/) });
    expect((await asClinic((db) => loadCampaign(db, g.campaign)))!.status).toBe('draft');

    const q = await asClinic((db) => queueCampaign(db, { clinicId: hbot, campaignId: g.campaign, userId: owner, sendAt: base, expected: 2, now: base }));
    expect(q).toMatchObject({ ok: true, queued: 2, delayed: false });
    const again = await asClinic((db) => queueCampaign(db, { clinicId: hbot, campaignId: g.campaign, userId: owner, sendAt: base, expected: 2, now: base }));
    expect(again).toMatchObject({ ok: false, error: expect.stringMatching(/already/) });

    expect(await sendDue(hbot, deps(), { campaignId: g.campaign, now: base })).toEqual({ sent: 2, failed: 0 });
    const after = await asClinic(async (db) => ({ c: await loadCampaign(db, g.campaign), r: await results(db, g.campaign) }));
    expect(after.c!.status).toBe('sent');
    expect(after.c!.skipped).toMatchObject({ 'Haven’t agreed to marketing texts': 1 });
    expect(after.r).toMatchObject({ sent: 2, queued: 0, testMode: 2 });
    // They now count towards the weekly cap.
    const p2 = await asClinic(async (db) => preview(db, (await loadCampaign(db, g.campaign))!, base));
    expect(p2.recipients).toHaveLength(0);
  });

  it('refuses health claims', async () => {
    const g = await group([{ name: 'Hal', marketing: 'granted' }]);
    await asClinic((db) => db.query(`UPDATE campaigns SET body = 'Our sessions cure everything' WHERE id = $1`, [g.campaign]));
    const r = await asClinic((db) => queueCampaign(db, { clinicId: hbot, campaignId: g.campaign, userId: owner, sendAt: base, expected: 1, now: base }));
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/cure/) });
  });

  it('moves evening sends to 8 am, and cancelling stops what is left', async () => {
    const g = await group([{ name: 'Ivy', marketing: 'granted' }, { name: 'Jo', marketing: 'granted' }]);
    const z = utcToZonedParts(base, tz);
    const evening = zonedTimeToUtc(z.y, z.m, z.d, 21, 0, tz);
    const q = await asClinic((db) => queueCampaign(db, { clinicId: hbot, campaignId: g.campaign, userId: owner, sendAt: evening, expected: 2, now: base }));
    expect(q.ok && q.delayed && utcToZonedParts(q.sendAt, tz).h).toBe(8);
    expect(await sendDue(hbot, deps(), { campaignId: g.campaign, now: new Date(evening.getTime() + 30 * 60e3) })).toEqual({ sent: 0, failed: 0 });
    expect(await asClinic((db) => cancelCampaign(db, g.campaign))).toBe(2);
    const r = await asClinic((db) => results(db, g.campaign));
    expect(r).toMatchObject({ sent: 0, stopped: 2, queued: 0 });
  });

  it('a STOP reply removes that person from a scheduled campaign', async () => {
    const g = await group([{ name: 'Kim', marketing: 'granted' }, { name: 'Lou', marketing: 'granted' }]);
    const later = new Date(base.getTime() + 2 * 3600e3);
    await asClinic((db) => queueCampaign(db, { clinicId: hbot, campaignId: g.campaign, userId: owner, sendAt: later, expected: 2, now: base }));
    const kim = await asClinic((db) => db.one<{ phone_e164: string }>(`SELECT phone_e164 FROM clients WHERE id = $1`, [g.ids.Kim]));
    await storeInbound(hbot, { kind: 'inbound', from: kim!.phone_e164, to: '', text: 'STOP', receivedAt: new Date(), dedupeKey: `in:test-${Math.random()}` }, deps());
    expect(await sendDue(hbot, deps(), { campaignId: g.campaign, now: later })).toEqual({ sent: 1, failed: 0 });
    const r = await asClinic((db) => results(db, g.campaign));
    expect(r).toMatchObject({ sent: 1, stopped: 1 });
  });

  it('other clinics can’t see a campaign', async () => {
    const g = await group([{ name: 'Mia', marketing: 'granted' }]);
    const other = await withTenant({ clinicId: '00000000-0000-0000-0000-000000000000', userId: null }, (db) => loadCampaign(db, g.campaign));
    expect(other).toBeNull();
  });
});
