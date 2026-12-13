/**
 * Sign-up safety: the "are you human" check and confirming the owner's email.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import type { Db } from '@/lib/db';
import { canResend, createVerification, useVerificationToken, verifyUrl } from '@/lib/email-verify';
import { welcomeEmail, type SignupInput } from '@/lib/signup';
import { checkTurnstile, turnstileSiteKey } from '@/lib/turnstile';

const env = { TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' };
const answer = (body: unknown, calls: URLSearchParams[] = []) =>
  (async (_url: unknown, init?: { body?: unknown }) => {
    calls.push(init?.body as URLSearchParams);
    return new Response(JSON.stringify(body));
  }) as unknown as typeof fetch;

describe('Turnstile check', () => {
  it('is off without both keys', async () => {
    expect(turnstileSiteKey({ TURNSTILE_SITE_KEY: 'site' })).toBeNull();
    expect(await checkTurnstile(null, null, { env: {} })).toEqual({ ok: true, skipped: true });
  });

  it('needs a token, and passes only what Cloudflare passes', async () => {
    expect(turnstileSiteKey(env)).toBe('site');
    expect(await checkTurnstile(null, null, { env })).toMatchObject({ ok: false });
    const calls: URLSearchParams[] = [];
    expect(await checkTurnstile('tok', '1.2.3.4', { env, fetcher: answer({ success: true }, calls) })).toEqual({ ok: true });
    expect(calls[0].get('secret')).toBe('secret');
    expect(calls[0].get('remoteip')).toBe('1.2.3.4');
    expect(await checkTurnstile('tok', null, { env, fetcher: answer({ success: false, 'error-codes': ['invalid-input-response'] }) })).toMatchObject({ ok: false });
  });

  it("doesn't block real people when Cloudflare is down", async () => {
    const down = (async () => { throw new Error('ECONNRESET'); }) as unknown as typeof fetch;
    expect(await checkTurnstile('tok', null, { env, fetcher: down })).toEqual({ ok: true, skipped: true });
  });
});

describe('welcome email', () => {
  it('carries the confirm link when there is one', () => {
    const input = { ownerName: 'Sam Lee', clinicName: 'Sam’s Recovery', timezone: 'Australia/Brisbane' } as SignupInput;
    const url = verifyUrl('https://app.tendwise.com.au/', 'abc');
    expect(url).toBe('https://app.tendwise.com.au/verify-email/abc');
    expect(welcomeEmail({ input, trialEnds: new Date('2027-01-13'), baseUrl: 'https://x', confirmUrl: url }).body).toContain(url);
    expect(welcomeEmail({ input, trialEnds: new Date('2027-01-13'), baseUrl: 'https://x' }).body).not.toContain('confirm');
  });
});

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
let app: pg.Pool;

if (url) {
  beforeAll(() => { app = new pg.Pool({ connectionString: url, max: 2 }); });
  afterAll(async () => app?.end());
}

async function asApp<T>(fn: (db: Db) => Promise<T>) {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    return await fn({
      query: async (s, p) => (await c.query(s, p)).rows,
      one: async (s, p) => (await c.query(s, p)).rows[0] ?? null,
    });
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

d('confirming an email', () => {
  it('new signups start unconfirmed; existing logins count as confirmed', async () => {
    await asApp(async (db) => {
      expect((await db.query(`SELECT 1 FROM users WHERE email_verified_at IS NULL`))).toHaveLength(0);
      const u = (await db.one<{ id: string; email_verified_at: Date | null }>(
        `INSERT INTO users (email, name, password_hash, email_verified_at) VALUES ('new-owner@example.com', 'New Owner', 'x', NULL) RETURNING id, email_verified_at`,
      ))!;
      expect(u.email_verified_at).toBeNull();

      const token = await createVerification(db, u.id);
      expect(await canResend(db, u.id)).toBe(false);
      expect(await useVerificationToken(db, 'not-a-real-token-123456789')).toBeNull();
      expect(await useVerificationToken(db, token)).toBe(u.id);
      expect((await db.one<{ v: boolean }>('SELECT email_verified_at IS NOT NULL AS v FROM users WHERE id = $1', [u.id]))!.v).toBe(true);
      // One use only.
      expect(await useVerificationToken(db, token)).toBeNull();
    });
  });

  it('expired links do nothing', async () => {
    await asApp(async (db) => {
      const u = (await db.one<{ id: string }>(`INSERT INTO users (email, name, password_hash, email_verified_at) VALUES ('late@example.com', 'Late', 'x', NULL) RETURNING id`))!;
      const token = await createVerification(db, u.id);
      await db.query(`UPDATE email_verifications SET expires_at = now() - interval '1 minute' WHERE user_id = $1`, [u.id]);
      expect(await useVerificationToken(db, token)).toBeNull();
    });
  });
});
