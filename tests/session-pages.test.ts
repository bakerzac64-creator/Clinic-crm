/**
 * Session pages: content parsing and checks (pure), and links per booking
 * against the seeded demo DB.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import type { Db } from '@/lib/db';
import { runAutomations } from '@/lib/messaging/engine';
import { bookingIcs, checkPage, parseBlocks } from '@/lib/session-pages/content';
import { pageForBooking, sessionTokenForBooking } from '@/lib/session-pages/store';

describe('session page content', () => {
  it('turns plain text into headings, paragraphs and lists', () => {
    expect(parseBlocks('## Before you arrive\nArrive early\nplease.\n\n- Water bottle\n- Cotton clothes\nThanks')).toEqual([
      { kind: 'h', text: 'Before you arrive' },
      { kind: 'p', text: 'Arrive early please.' },
      { kind: 'ul', items: ['Water bottle', 'Cotton clothes'] },
      { kind: 'p', text: 'Thanks' },
    ]);
    // Never HTML: tags stay as text.
    expect(parseBlocks('<script>x</script>')).toEqual([{ kind: 'p', text: '<script>x</script>' }]);
  });

  it('blocks outcome claims, and only notes clinical words', () => {
    expect(checkPage('Your session', 'Bring a water bottle')).toEqual({ claims: [], clinical: [] });
    expect(checkPage('Your session', 'Oxygen that heals, guaranteed').claims).toEqual(['promises healing', 'guarantees a result']);
    const safety = checkPage('Your session', 'Tell us if you are pregnant or have had surgery recently.');
    expect(safety.claims).toEqual([]);
    expect(safety.clinical.length).toBeGreaterThan(0);
  });

  it('makes a calendar file', () => {
    const ics = bookingIcs({
      uid: 'b1', title: '50 min session at Demo, Clinic', start: new Date('2026-12-02T00:30:00Z'), end: new Date('2026-12-02T01:20:00Z'),
      location: 'Bowen Hills QLD 4006', url: 'https://x.example/s/abc', now: new Date('2026-11-30T00:00:00Z'),
    });
    expect(ics).toContain('DTSTART:20261202T003000Z');
    expect(ics).toContain('SUMMARY:50 min session at Demo\\, Clinic');
    expect(ics.split('\r\n')[0]).toBe('BEGIN:VCALENDAR');
  });
});

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
let app: pg.Pool;
let hbot: string;

if (url) {
  beforeAll(async () => {
    app = new pg.Pool({ connectionString: url });
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    hbot = (await admin.query(`SELECT id FROM clinics WHERE name LIKE 'Hyperbaric%(Demo)'`)).rows[0].id;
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

const upcoming = (c: pg.PoolClient) =>
  c.query(`SELECT id, service_id FROM bookings WHERE status = 'booked' AND starts_at > now() ORDER BY starts_at LIMIT 1`).then((r) => r.rows[0]);

d('session pages (database)', () => {
  it('a booking gets one personal link, to its service page or the default', async () => {
    await inClinic(hbot, async (c, db) => {
      const b = await upcoming(c);
      const def = (await c.query(`SELECT id FROM session_pages WHERE is_default`)).rows[0].id;
      expect((await pageForBooking(db, b.id))?.id).toBe(def);
      const t1 = await sessionTokenForBooking(db, hbot, b.id);
      const t2 = await sessionTokenForBooking(db, hbot, b.id);
      expect(t1).toMatch(/^[a-f0-9]{48}$/);
      expect(t2).toBe(t1);

      const own = (await c.query(`INSERT INTO session_pages (clinic_id, title, slug, published) VALUES ($1, 'Own', 'own', true) RETURNING id`, [hbot])).rows[0].id;
      await c.query(`UPDATE services SET session_page_id = $1 WHERE id = $2`, [own, b.service_id]);
      expect((await pageForBooking(db, b.id))?.id).toBe(own);

      await c.query(`UPDATE session_pages SET published = false`);
      expect(await pageForBooking(db, b.id)).toBeNull();
      expect(await sessionTokenForBooking(db, hbot, b.id)).toBeNull();
    });
  });

  it('the database refuses to publish a page with outcome claims', async () => {
    await inClinic(hbot, async (c) => {
      await expect(c.query(
        `INSERT INTO session_pages (clinic_id, title, slug, published, compliance_status) VALUES ($1, 'Bad', 'bad', true, 'flagged')`, [hbot],
      )).rejects.toThrow();
    });
  });

  it('links resolve without a sign-in, published pages only', async () => {
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    try {
      await admin.query("SELECT set_config('app.clinic_id', $1, false)", [hbot]);
      const page = (await admin.query(`SELECT id, public_key FROM session_pages WHERE is_default`)).rows[0];
      const b = (await admin.query(`SELECT id, client_id FROM bookings WHERE clinic_id = $1 AND status = 'booked' AND starts_at > now() LIMIT 1`, [hbot])).rows[0];
      const v = (await admin.query(
        `INSERT INTO session_page_visits (clinic_id, session_page_id, booking_id, client_id) VALUES ($1, $2, $3, $4)
         ON CONFLICT (booking_id) WHERE booking_id IS NOT NULL DO UPDATE SET opens = session_page_visits.opens RETURNING id, token`,
        [hbot, page.id, b.id, b.client_id],
      )).rows[0];
      await inClinic(null, async (c) => {
        expect((await c.query(`SELECT count(*)::int AS n FROM session_pages`)).rows[0].n).toBe(0);
        expect((await c.query(`SELECT * FROM session_visit_by_token($1)`, [v.token])).rows[0]).toMatchObject({ clinic_id: hbot, session_page_id: page.id });
        expect((await c.query(`SELECT * FROM session_page_by_key($1)`, [page.public_key])).rows[0]).toMatchObject({ clinic_id: hbot });
      });
      await admin.query(`UPDATE session_pages SET published = false WHERE id = $1`, [page.id]);
      await inClinic(null, async (c) => {
        expect((await c.query(`SELECT * FROM session_visit_by_token($1)`, [v.token])).rows).toHaveLength(0);
        expect((await c.query(`SELECT * FROM session_page_by_key($1)`, [page.public_key])).rows).toHaveLength(0);
      });
      await admin.query(`UPDATE session_pages SET published = true WHERE id = $1`, [page.id]);
      await admin.query(`DELETE FROM session_page_visits WHERE id = $1`, [v.id]);
    } finally {
      await admin.end();
    }
  });

  it('booking confirmations carry the personal link', async () => {
    await inClinic(hbot, async (c, db) => {
      await c.query(`UPDATE automations SET enabled = (recipe_key = 'booking_confirmation')`);
      const b = (await c.query(
        `SELECT b.id, b.created_at FROM bookings b JOIN clients x ON x.id = b.client_id
         WHERE b.status = 'booked' AND b.starts_at > now() AND (x.phone_e164 IS NOT NULL OR x.email IS NOT NULL)
         ORDER BY b.created_at DESC LIMIT 1`,
      )).rows[0];
      await runAutomations(db, hbot, new Date(new Date(b.created_at).getTime() + 60e3));
      const m = (await c.query(
        `SELECT m.body, v.token FROM messages m JOIN automation_runs r ON r.id = m.automation_run_id
         JOIN session_page_visits v ON v.booking_id = r.booking_id WHERE r.booking_id = $1`, [b.id],
      )).rows[0];
      expect(m.body).toContain(`What to expect: `);
      expect(m.body).toContain(`/s/${m.token}`);
      // The demo location has parking directions, so they go in too.
      expect(m.body).toMatch(/Parking: Two free customer bays[^]*\. What to expect/);
    });
  });
});
