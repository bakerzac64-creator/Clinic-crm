/**
 * Review requests and testimonials: the wording check (pure) and the
 * database rules against the seeded demo DB.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import type { Db } from '@/lib/db';
import { runAutomations } from '@/lib/messaging/engine';
import { addReview, saveExcerpt, saveFeedback, setPublished } from '@/lib/reviews/store';
import { displayName, isExcerptOf, sentences, suggestExcerpt, testimonialFlags } from '@/lib/reviews/testimonials';

describe('testimonial wording check', () => {
  it('passes reviews about the visit itself', () => {
    for (const t of [
      'Lovely staff and the rooms were spotless.',
      'Friendly, professional and always on time. Free parking out the front too.',
      'Easy to book online and I will definitely be back.',
      'Great value packs and a warm welcome every time.',
    ]) expect(testimonialFlags(t), t).toEqual([]);
  });

  it('flags symptoms, results, comparisons and other practitioners', () => {
    expect(testimonialFlags('My knee pain is so much better after ten sessions')).toEqual(
      expect.arrayContaining(['describes a health result', 'mentions a symptom, condition or body part']),
    );
    expect(testimonialFlags('Nothing else worked until I came here')).toContain('compares with other treatments or practitioners');
    expect(testimonialFlags('My physio recommended them')).toContain('mentions medicine or another health practitioner');
    expect(testimonialFlags('I sleep so much better now')).toContain('describes a health result');
    expect(testimonialFlags('Recovered from my injury in half the time')).toEqual(
      expect.arrayContaining(['describes a health result', 'mentions a symptom, condition or body part']),
    );
    expect(testimonialFlags('The oxygen therapy was relaxing')).toContain('describes the treatment itself');
  });

  it('only allows excerpts made of the reviewer’s own sentences', () => {
    const original = 'Nothing else worked for my back. Easy booking and a warm welcome!';
    expect(sentences(original)).toEqual(['Nothing else worked for my back.', 'Easy booking and a warm welcome!']);
    expect(isExcerptOf('Easy booking and a warm welcome!', original)).toBe(true);
    expect(isExcerptOf('… easy booking and a warm welcome', original)).toBe(true);
    expect(isExcerptOf('Easy booking and a very warm welcome!', original)).toBe(false);
    expect(isExcerptOf('', original)).toBe(false);
    expect(suggestExcerpt(original)).toBe('Easy booking and a warm welcome!');
    expect(suggestExcerpt('My back pain is gone.')).toBeNull();
  });

  it('shows first name and last initial', () => {
    expect(displayName('Sam', 'Taylor')).toBe('Sam T.');
    expect(displayName('Sam', null)).toBe('Sam');
  });
});

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
let app: pg.Pool;
let hbot: string;
let owner: string;

if (url) {
  beforeAll(async () => {
    app = new pg.Pool({ connectionString: url });
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    const rows = (await admin.query(`SELECT id, name FROM clinics WHERE name LIKE '%(Demo)'`)).rows;
    hbot = rows.find((r) => r.name.startsWith('Hyperbaric')).id;
    owner = (await admin.query(`SELECT id FROM users WHERE email = 'owner@hbot.demo'`)).rows[0].id;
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

async function newRequest(c: pg.PoolClient, clinicId: string) {
  const client = (await c.query(`SELECT id FROM clients WHERE deleted_at IS NULL LIMIT 1`)).rows[0].id;
  return (await c.query(`INSERT INTO review_requests (clinic_id, client_id) VALUES ($1, $2) RETURNING id, token`, [clinicId, client])).rows[0] as { id: string; token: string };
}

d('reviews (database)', () => {
  it('a review link finds its clinic without a sign-in, and expires', async () => {
    const req = await inClinic(hbot, async (c) => {
      const r = await newRequest(c, hbot);
      await c.query('COMMIT');
      return r;
    });
    try {
      await inClinic(null, async (c) => {
        // No clinic context: the table itself is invisible…
        expect((await c.query(`SELECT count(*)::int AS n FROM review_requests`)).rows[0].n).toBe(0);
        // …but the link resolves to first name and clinic only.
        const row = (await c.query(`SELECT * FROM review_request_by_token($1)`, [req.token])).rows[0];
        expect(row.clinic_id).toBe(hbot);
        expect(Object.keys(row).sort()).toEqual(['clinic_id', 'clinic_name', 'feedback_at', 'first_name', 'google_review_url', 'request_id']);
        expect((await c.query(`SELECT * FROM review_request_by_token('nope')`)).rows).toHaveLength(0);
      });
    } finally {
      const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
      await admin.connect();
      await admin.query(`UPDATE review_requests SET created_at = now() - interval '61 days' WHERE id = $1`, [req.id]);
      expect((await admin.query(`SELECT * FROM review_request_by_token($1)`, [req.token])).rows).toHaveLength(0);
      await admin.query(`DELETE FROM review_requests WHERE id = $1`, [req.id]);
      await admin.end();
    }
  });

  it('feedback is taken once; low ratings make a task; permission makes a testimonial', async () => {
    await inClinic(hbot, async (c, db) => {
      const req = await newRequest(c, hbot);
      expect(await saveFeedback(db, hbot, req.id, { rating: 2, text: 'My back pain is no better.', consent: true })).toBe('saved');
      expect(await saveFeedback(db, hbot, req.id, { rating: 5, text: 'Changed my mind', consent: true })).toBe('already');
      const rr = (await c.query(`SELECT rating, private_feedback FROM review_requests WHERE id = $1`, [req.id])).rows[0];
      expect(rr).toEqual({ rating: 2, private_feedback: 'My back pain is no better.' });
      const rev = (await c.query(`SELECT ahpra_status, public_consent, publish_on_site FROM reviews WHERE review_request_id = $1`, [req.id])).rows[0];
      expect(rev).toEqual({ ahpra_status: 'flagged', public_consent: true, publish_on_site: false });
      const tasks = (await c.query(`SELECT count(*)::int AS n FROM tasks WHERE title LIKE '%feedback (2 out of 5)%' AND created_at > now() - interval '1 minute'`)).rows[0].n;
      expect(tasks).toBeGreaterThan(0);

      const quiet = await newRequest(c, hbot);
      await saveFeedback(db, hbot, quiet.id, { rating: 5, text: 'Lovely staff', consent: false });
      expect((await c.query(`SELECT count(*)::int AS n FROM reviews WHERE review_request_id = $1`, [quiet.id])).rows[0].n).toBe(0);
    });
  });

  it('flagged or unconsented testimonials never reach the website', async () => {
    await inClinic(hbot, async (c, db) => {
      const flagged = await addReview(db, hbot, owner, { source: 'google', authorName: 'Test A.', rating: 5, consent: true, text: 'Fixed my shoulder. Lovely staff.' });
      expect(await setPublished(db, flagged, owner, true)).toBe('flagged');
      const noConsent = await addReview(db, hbot, owner, { source: 'google', authorName: 'Test B.', rating: 5, consent: false, text: 'Lovely staff.' });
      expect(await setPublished(db, noConsent, owner, true)).toBe('no_consent');
      // The database refuses too, whatever the app does.
      await c.query('SAVEPOINT s');
      await expect(c.query(`UPDATE reviews SET publish_on_site = true WHERE id = $1`, [flagged])).rejects.toThrow();
      await c.query('ROLLBACK TO SAVEPOINT s');
      await expect(c.query(`UPDATE reviews SET publish_on_site = true WHERE id = $1`, [noConsent])).rejects.toThrow();
    });
  });

  it('a flagged review can be shown as an excerpt, not reworded', async () => {
    await inClinic(hbot, async (_c, db) => {
      const id = await addReview(db, hbot, owner, { source: 'google', authorName: 'Test C.', rating: 5, consent: true, text: 'Fixed my shoulder. Lovely staff.' });
      expect(await saveExcerpt(db, id, owner, 'Lovely, caring staff.')).toMatchObject({ ok: false });
      expect(await saveExcerpt(db, id, owner, 'Fixed my shoulder.')).toMatchObject({ ok: false });
      expect(await saveExcerpt(db, id, owner, 'Lovely staff.')).toEqual({ ok: true, status: 'edited' });
      expect(await setPublished(db, id, owner, true)).toBe('ok');
      // Going back to the full text takes it off the website again.
      expect(await saveExcerpt(db, id, owner, '')).toMatchObject({ ok: false });
      const r = await db.one<{ publish_on_site: boolean; ahpra_status: string }>(`SELECT publish_on_site, ahpra_status FROM reviews WHERE id = $1`, [id]);
      expect(r).toEqual({ publish_on_site: false, ahpra_status: 'flagged' });
    });
  });

  it('the review request automation gives each person their own link', async () => {
    await inClinic(hbot, async (c, db) => {
      await c.query(`UPDATE automations SET enabled = (recipe_key = 'review_request')`);
      // Run as of the day after the most recent first visit by someone with a mobile.
      const b = (await c.query(
        `SELECT b.ends_at FROM bookings b JOIN clients x ON x.id = b.client_id
         WHERE b.status = 'completed' AND x.phone_e164 IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM bookings e WHERE e.client_id = b.client_id AND e.starts_at < b.starts_at AND e.status = 'completed')
         ORDER BY b.ends_at DESC LIMIT 1`,
      )).rows[0];
      const r = await runAutomations(db, hbot, new Date(new Date(b.ends_at).getTime() + 21 * 3600e3));
      expect(r.drafted).toBeGreaterThan(0);
      const msgs = (await c.query(
        `SELECT m.body, rr.token FROM messages m JOIN automation_runs r ON r.id = m.automation_run_id
         JOIN automations a ON a.id = r.automation_id AND a.recipe_key = 'review_request'
         JOIN review_requests rr ON rr.client_id = m.client_id AND rr.created_at > now() - interval '1 minute'`,
      )).rows;
      expect(msgs.length).toBe(r.drafted);
      for (const m of msgs) expect(m.body).toContain(`/r/${m.token}`);
    });
  });
});
