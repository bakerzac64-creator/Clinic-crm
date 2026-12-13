/**
 * Launch safety: a queued text is sent once even when two senders race for it,
 * and error reports never carry client details.
 */
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import type { Db } from '@/lib/db';
import { deliver } from '@/lib/textback/engine';
import type { SmsSender } from '@/lib/textback/sms';
import type { EmailSender } from '@/lib/email/sender';
import { describeError, redact, reportError, resetAlertThrottle, ALERT_EVERY_MS } from '@/lib/errors';

/** The readable text of a raw MIME email (base64 parts decoded). */
function decodeParts(raw: string): string {
  return raw + raw.split(/\r?\n\r?\n/).map((block) => {
    const b = block.split(/\r?\n/).filter((l) => !l.startsWith('--')).join('');
    return /^[A-Za-z0-9+/=]{16,}$/.test(b) ? Buffer.from(b, 'base64').toString('utf8') : '';
  }).join('\n');
}

describe('error reports', () => {
  beforeEach(() => resetAlertThrottle());

  it('blank out emails, phone numbers and quoted values', () => {
    expect(redact('duplicate for sam.lee@example.com and +61 491 570 156')).toBe('duplicate for [email] and [number]');
    expect(redact('invalid input syntax for type uuid: "Sam Lee"')).toBe('invalid input syntax for type uuid: "…"');
    const pgErr = Object.assign(new Error('duplicate key value violates unique constraint "clients_email"'), { code: '23505', detail: 'Key (email)=(sam@example.com) already exists.' });
    const d = describeError(pgErr);
    expect(d).toEqual({ type: 'Error', code: '23505', message: 'duplicate key value violates unique constraint "…"' });
    expect(JSON.stringify(d)).not.toContain('sam@example.com');
  });

  it('logs one JSON line, and emails at most one alert per 10 minutes', async () => {
    const lines: string[] = [];
    const sent: string[] = [];
    const sender: EmailSender = {
      test: false, fromAddress: 'alerts@tendwise.com.au',
      async send(m) { sent.push(decodeParts(m.raw)); return { ok: true, providerId: 'x', test: false }; },
    };
    const env = { ERROR_ALERT_EMAIL: 'zb@tendwise.com.au', APP_BASE_URL: 'https://app.example.com' };
    const t0 = Date.UTC(2026, 11, 13);
    const opts = { env, sender, log: (l: string) => lines.push(l) };
    expect(await reportError(new Error('boom for sam@example.com'), { where: 'cron automations', clinicId: 'c1' }, { ...opts, now: t0 })).toBe('alerted');
    expect(await reportError(new Error('boom again'), { where: 'cron automations' }, { ...opts, now: t0 + 60_000 })).toBe('throttled');
    expect(await reportError(new Error('later'), { where: 'GET /clients (render)' }, { ...opts, now: t0 + ALERT_EVERY_MS + 1 })).toBe('alerted');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0])).toMatchObject({ level: 'error', event: 'app_error', where: 'cron automations', clinicId: 'c1', message: 'boom for [email]' });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('Plus 1 more error');
    expect(sent.join()).not.toContain('sam@example.com');
    // No alert address: log only.
    expect(await reportError(new Error('x'), { where: 'y' }, { env: {}, log: () => {} })).toBe('logged');
  });
});

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
let app: pg.Pool;
let admin: pg.Client;
let hbot: string;
const created: string[] = [];

if (url) {
  beforeAll(async () => {
    app = new pg.Pool({ connectionString: url, max: 4 });
    admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    hbot = (await admin.query(`SELECT id FROM clinics WHERE name LIKE 'Hyperbaric%(Demo)'`)).rows[0].id;
  });
  afterAll(async () => {
    if (created.length) await admin?.query('DELETE FROM messages WHERE id = ANY($1)', [created]);
    await admin?.end();
    await app?.end();
  });
}

/** A real, committed tenant transaction as crm_app (like the web app's withTenant). */
async function withClinic<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.clinic_id', $1, true)", [hbot]);
    const db: Db = {
      query: async (sql, params) => (await c.query(sql, params)).rows,
      one: async (sql, params) => (await c.query(sql, params)).rows[0] ?? null,
    };
    const out = await fn(db);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

d('sending a text', () => {
  it('sends a queued text once, even when two senders race for it', async () => {
    const id = await withClinic(async (db) => {
      const client = await db.one<{ id: string }>(`SELECT id FROM clients WHERE phone_e164 LIKE '+614%' AND deleted_at IS NULL LIMIT 1`);
      const m = await db.one<{ id: string }>(
        `INSERT INTO messages (clinic_id, client_id, channel, direction, body, purpose, status, scheduled_for)
         VALUES ($1, $2, 'sms', 'out', 'See you tomorrow at 10', 'transactional', 'queued', now()) RETURNING id`,
        [hbot, client!.id],
      );
      return m!.id;
    });
    created.push(id);

    let calls = 0;
    const slow: SmsSender = {
      test: false,
      async send() { calls++; await new Promise((r) => setTimeout(r, 150)); return { ok: true, providerId: `mm-${calls}`, test: false }; },
    };
    const deps = { withDb: withClinic, ai: null, sender: slow };
    const results = await Promise.all([deliver(id, deps), deliver(id, deps), deliver(id, deps)]);
    expect(calls).toBe(1);
    expect(results.filter(Boolean)).toHaveLength(1);
    const row = (await admin.query('SELECT status, provider_id, sent_at FROM messages WHERE id = $1', [id])).rows[0];
    expect(row).toMatchObject({ status: 'sent', provider_id: 'mm-1' });
    expect(row.sent_at).not.toBeNull();
  });

  it('marks a text failed when the provider refuses it, and never retries it by itself', async () => {
    const id = await withClinic(async (db) => {
      const client = await db.one<{ id: string }>(`SELECT id FROM clients WHERE phone_e164 LIKE '+614%' AND deleted_at IS NULL LIMIT 1`);
      return (await db.one<{ id: string }>(
        `INSERT INTO messages (clinic_id, client_id, channel, direction, body, purpose, status, scheduled_for)
         VALUES ($1, $2, 'sms', 'out', 'Hi', 'transactional', 'queued', now()) RETURNING id`, [hbot, client!.id],
      ))!.id;
    });
    created.push(id);
    let calls = 0;
    const refusing: SmsSender = { test: false, async send() { calls++; return { ok: false, error: 'Insufficient credit' }; } };
    expect(await deliver(id, { withDb: withClinic, ai: null, sender: refusing })).toBe(false);
    expect(await deliver(id, { withDb: withClinic, ai: null, sender: refusing })).toBe(false);
    expect(calls).toBe(1);
    expect((await admin.query('SELECT status, error FROM messages WHERE id = $1', [id])).rows[0]).toEqual({ status: 'failed', error: 'Insufficient credit' });
  });
});
