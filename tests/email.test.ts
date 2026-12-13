/**
 * Outgoing email: MIME, rendering, unsubscribe tokens, SES events, and the
 * send/bounce/unsubscribe flow against the seeded demo DB.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import type { Db } from '@/lib/db';
import { applySesEvent, parseSesEvent } from '@/lib/email/events';
import { buildRawEmail, encodeHeader, formatAddress } from '@/lib/email/mime';
import { renderEmail } from '@/lib/email/render';
import { deliverEmail } from '@/lib/email/send';
import { cleanTags, emailConfig, explainSesError, sesSender, type EmailSender } from '@/lib/email/sender';
import { readUnsubscribeToken, recordEmailOptOut, unsubscribeToken } from '@/lib/email/unsubscribe';
import { sendDueMessages } from '@/lib/messaging/dispatch';

loadEnv();
process.env.APP_ENCRYPTION_KEY ||= 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
process.env.APP_BASE_URL ||= 'http://localhost:3000';

const CLINIC = '11111111-2222-4333-8444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

/** Decodes the base64 parts of a raw email so tests can read the wording. */
function decodeParts(raw: string): string {
  return raw.split(/\r\n\r\n/).slice(1).map((chunk) => {
    const b = chunk.split(/\r\n--/)[0].replace(/\r\n/g, '');
    return /^[A-Za-z0-9+/=]+$/.test(b) && b.length > 8 ? Buffer.from(b, 'base64').toString('utf8') : chunk;
  }).join('\n');
}

describe('email building blocks', () => {
  it('builds a text + HTML email with safe headers', () => {
    const raw = buildRawEmail({
      from: { name: 'Hyperbaric O2 Health', email: 'hello@tendwise.com.au' }, to: 'sam@example.com', replyTo: 'clinic@example.com',
      subject: 'You’re booked in', text: 'Hi Sam', html: '<p>Hi Sam</p>', headers: { 'List-Unsubscribe': '<https://x/u/1>', 'Bad Header': 'x' },
    }, 'B');
    expect(raw).toContain('From: "Hyperbaric O2 Health" <hello@tendwise.com.au>');
    expect(raw).toContain('Reply-To: clinic@example.com');
    expect(raw).toContain(`Subject: ${encodeHeader('You’re booked in')}`);
    expect(raw).toMatch(/^Subject: =\?UTF-8\?B\?/m);
    expect(raw).toContain('List-Unsubscribe: <https://x/u/1>');
    expect(raw).not.toContain('Bad Header');
    expect(raw).toContain('Content-Type: multipart/alternative; boundary="B"');
    expect(decodeParts(raw)).toContain('<p>Hi Sam</p>');
  });

  it('refuses header injection in addresses and names', () => {
    expect(() => formatAddress({ email: 'a@b.com\r\nBcc: x@y.com' })).toThrow();
    expect(() => formatAddress({ email: 'a b@c.com' })).toThrow();
    expect(formatAddress({ name: 'Evil\r\nBcc: x@y.com', email: 'a@b.com' })).toBe('"Evil Bcc: x@y.com" <a@b.com>');
    expect(encodeHeader('Hi\r\nBcc: x')).toBe('Hi Bcc: x');
  });

  it('adds the Spam Act footer and the real unsubscribe link', () => {
    const look = { clinicName: 'Demo <Clinic>', contactLine: '07 3000 0000', preferencesUrl: 'https://app/u/tok', purpose: 'marketing' as const };
    const { text, html } = renderEmail('Hi Sam, come back soon: https://book.example.com/x.\n\nUnsubscribe: {unsubscribe_link}', look);
    expect(text).toContain('Sent by Demo <Clinic> · 07 3000 0000.');
    expect(text).toContain('Unsubscribe: https://app/u/tok');
    expect(text).not.toContain('{unsubscribe_link}');
    expect(text.match(/Unsubscribe:/g)).toHaveLength(1);
    expect(html).toContain('Demo &lt;Clinic&gt;');
    expect(html).toContain('<a href="https://book.example.com/x"');
    expect(renderEmail('Your booking is at 2pm', { ...look, purpose: 'transactional' }).text).toContain('Stop these emails: https://app/u/tok');
  });

  it('signs unsubscribe links so nobody can forge one', () => {
    const t = unsubscribeToken(CLINIC, CLIENT);
    expect(readUnsubscribeToken(t)).toEqual({ clinicId: CLINIC, clientId: CLIENT });
    const [ids, sig] = t.split('.');
    const other = unsubscribeToken(CLINIC, 'aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff').split('.')[0];
    expect(readUnsubscribeToken(`${other}.${sig}`)).toBeNull();
    expect(readUnsubscribeToken(`${ids}.${'A'.repeat(22)}`)).toBeNull();
    expect(readUnsubscribeToken('nope')).toBeNull();
  });

  it('is in test mode until a from-address and key are set', () => {
    expect(emailConfig({}).live).toBe(false);
    expect(emailConfig({ EMAIL_FROM_ADDRESS: 'hello@tendwise.com.au' }).live).toBe(false);
    const live = emailConfig({ EMAIL_FROM_ADDRESS: 'hello@tendwise.com.au', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b' });
    expect(live).toMatchObject({ live: true, region: 'ap-southeast-2' });
    expect(emailConfig({ EMAIL_FROM_ADDRESS: 'x@y.au', SES_USE_ROLE: '1' }).live).toBe(true);
  });

  it('passes the raw email, configuration set and tags to SES', async () => {
    const calls: any[] = [];
    const s = sesSender(
      { EMAIL_FROM_ADDRESS: 'hello@tendwise.com.au', SES_CONFIGURATION_SET: 'tendwise-sending', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b' },
      { send: async (cmd: any) => { calls.push(cmd.input); return { MessageId: 'ses-1' }; } } as any,
    );
    expect(await s.send({ to: 'sam@example.com', raw: 'RAW', tags: { clinic: CLINIC, message: CLIENT, bad: 'has space' } })).toEqual({ ok: true, providerId: 'ses-1', test: false });
    expect(calls[0]).toMatchObject({ FromEmailAddress: 'hello@tendwise.com.au', ConfigurationSetName: 'tendwise-sending', Destination: { ToAddresses: ['sam@example.com'] } });
    expect(Buffer.from(calls[0].Content.Raw.Data).toString()).toBe('RAW');
    expect(calls[0].EmailTags).toEqual([{ Name: 'clinic', Value: CLINIC }, { Name: 'message', Value: CLIENT }]);
    expect(cleanTags({ 'bad key': 'x' })).toEqual([]);
    const failing = sesSender({ EMAIL_FROM_ADDRESS: 'h@t.au' }, { send: async () => { throw Object.assign(new Error('Email address is not verified. The following identities failed the check'), { name: 'MessageRejected' }); } } as any);
    expect(await failing.send({ to: 'a@b.com', raw: 'x', tags: {} })).toMatchObject({ ok: false, error: expect.stringMatching(/sandbox/) });
    expect(explainSesError({ name: 'TooManyRequestsException', message: 'Maximum sending rate exceeded' })).toMatch(/busy/);
  });

  it('reads SES bounce, complaint and delivery events with their tags', () => {
    const mail = { messageId: 'ses-1', tags: { clinic: [CLINIC], message: [CLIENT] } };
    const b = parseSesEvent(JSON.stringify({ eventType: 'Bounce', mail, bounce: { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: 'Sam <SAM@Example.com>', diagnosticCode: 'smtp; 550 5.1.1 user unknown' }] } }));
    expect(b).toMatchObject({ kind: 'bounce', permanent: true, clinicId: CLINIC, messageId: CLIENT, recipients: [{ email: 'sam@example.com' }] });
    const soft = parseSesEvent(JSON.stringify({ notificationType: 'Bounce', mail: { messageId: 'x' }, bounce: { bounceType: 'Transient', bouncedRecipients: [] } }));
    expect(soft).toMatchObject({ kind: 'bounce', permanent: false, clinicId: null });
    expect(parseSesEvent(JSON.stringify({ eventType: 'Complaint', mail, complaint: { complainedRecipients: [{ emailAddress: 'sam@example.com' }] } })))
      .toMatchObject({ kind: 'complaint', recipients: ['sam@example.com'] });
    expect(parseSesEvent(JSON.stringify({ eventType: 'Delivery', mail, delivery: { timestamp: '2026-12-10T01:00:00Z' } }))).toMatchObject({ kind: 'delivery' });
    expect(parseSesEvent(JSON.stringify({ eventType: 'Open', mail }))).toBeNull();
    expect(parseSesEvent(JSON.stringify({ eventType: 'Bounce', mail: { ...mail, tags: { clinic: ["x' OR 1=1"] } }, bounce: {} }))).toMatchObject({ clinicId: null });
    expect(parseSesEvent('not json')).toBeNull();
  });
});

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
    await c.query('BEGIN');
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

function fakeSender() {
  const sent: { to: string; raw: string; tags: Record<string, string> }[] = [];
  const sender: EmailSender = {
    test: false, fromAddress: 'hello@tendwise.com.au',
    async send(m) { sent.push(m); return { ok: true, providerId: `ses-${sent.length}`, test: false }; },
  };
  return { sent, sender };
}

const NOON_BNE = new Date('2026-12-10T03:00:00Z'); // 1 pm Brisbane
const NIGHT_BNE = new Date('2026-12-10T12:00:00Z'); // 10 pm Brisbane

/** A queued automation email for a client of this clinic. */
async function queueEmail(db: Db, clinicId: string, a: { clientId: string; purpose?: 'transactional' | 'marketing'; recipe?: string; bookingId?: string | null; at?: Date }) {
  const auto = await db.one<{ id: string }>(`SELECT id FROM automations WHERE recipe_key = $1`, [a.recipe ?? 'post_session']);
  const run = await db.one<{ id: string }>(
    `INSERT INTO automation_runs (clinic_id, automation_id, client_id, booking_id, trigger_key, scheduled_for, status)
     VALUES ($1, $2, $3, $4, 'test:' || gen_random_uuid(), $5, 'scheduled') RETURNING id`,
    [clinicId, auto!.id, a.clientId, a.bookingId ?? null, a.at ?? new Date(NOON_BNE.getTime() - 3600e3)],
  );
  const m = await db.one<{ id: string }>(
    `INSERT INTO messages (clinic_id, client_id, channel, direction, automation_run_id, body, subject, purpose, status, scheduled_for)
     VALUES ($1, $2, 'email', 'out', $3, 'Thanks for coming in today. Book again: https://book.example.com', 'Thanks for coming in', $4, 'queued', $5) RETURNING id`,
    [clinicId, a.clientId, run!.id, a.purpose ?? 'transactional', a.at ?? new Date(NOON_BNE.getTime() - 3600e3)],
  );
  return m!.id;
}

d('email sending (database)', () => {
  it('sends due emails with the clinic’s name, reply-to and footer, and only in sending hours', async () => {
    await inClinic(hbot, async (c, db) => {
      const client = (await c.query(`SELECT id, email FROM clients WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1`)).rows[0];
      await c.query(`UPDATE clients SET email = 'sam.test@example.com' WHERE id = $1`, [client.id]);
      await c.query(`INSERT INTO email_settings (clinic_id, from_name, reply_to, contact_line) VALUES ($1, 'Hyperbaric O2 Health', 'matt@example.com', '07 3000 0000')`, [hbot]);
      const id = await queueEmail(db, hbot, { clientId: client.id });
      const { sent, sender } = fakeSender();

      expect((await sendDueMessages({ withDb: (fn) => fn(db), email: sender }, { now: NIGHT_BNE })).email).toBe(0);
      const r = await sendDueMessages({ withDb: (fn) => fn(db), email: sender }, { now: NOON_BNE });
      expect(r.email).toBe(1);
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe('sam.test@example.com');
      expect(sent[0].tags).toMatchObject({ clinic: hbot, message: id });
      expect(sent[0].raw).toContain('From: "Hyperbaric O2 Health" <hello@tendwise.com.au>');
      expect(sent[0].raw).toContain('Reply-To: matt@example.com');
      expect(sent[0].raw).toMatch(/List-Unsubscribe: <http.*\/u\//);
      expect(decodeParts(sent[0].raw)).toContain('07 3000 0000');
      const m = (await c.query(`SELECT status, provider_id, to_address, sent_at FROM messages WHERE id = $1`, [id])).rows[0];
      expect(m).toMatchObject({ status: 'sent', provider_id: 'ses-1', to_address: 'sam.test@example.com' });
      // Never twice.
      expect(await deliverEmail(id, { withDb: (fn) => fn(db), sender })).toBe('gone');
    });
  });

  it('marks a bounced address invalid, stops further emails and adds a to-do', async () => {
    await inClinic(hbot, async (c, db) => {
      const client = (await c.query(`SELECT id FROM clients WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1 OFFSET 1`)).rows[0];
      await c.query(`UPDATE clients SET email = 'Bounce.Test@example.com' WHERE id = $1`, [client.id]);
      const id = await queueEmail(db, hbot, { clientId: client.id });
      const { sender } = fakeSender();
      expect(await deliverEmail(id, { withDb: (fn) => fn(db), sender })).toBe('sent');
      const later = await queueEmail(db, hbot, { clientId: client.id, at: new Date(NOON_BNE.getTime() + 86400e3) });

      const ev = parseSesEvent(JSON.stringify({
        eventType: 'Bounce', mail: { messageId: 'ses-1', tags: { clinic: [hbot], message: [id] } },
        bounce: { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: 'bounce.test@example.com' }] },
      }))!;
      expect(await applySesEvent(db, hbot, ev)).toMatchObject({ suppressed: 1, clientsMarked: 1, messageUpdated: true });
      expect(await applySesEvent(db, hbot, ev)).toMatchObject({ suppressed: 0, clientsMarked: 0 }); // SNS repeat
      expect((await c.query(`SELECT status, flags FROM messages WHERE id = $1`, [id])).rows[0]).toMatchObject({ status: 'failed', flags: expect.arrayContaining(['bounce']) });
      expect((await c.query(`SELECT status FROM messages WHERE id = $1`, [later])).rows[0].status).toBe('rejected');
      expect((await c.query(`SELECT email_invalid_at FROM clients WHERE id = $1`, [client.id])).rows[0].email_invalid_at).not.toBeNull();
      expect((await c.query(`SELECT count(*)::int AS n FROM tasks WHERE client_id = $1 AND title LIKE '%bounce%'`, [client.id])).rows[0].n).toBe(1);

      // A new email is refused before it reaches SES.
      const again = await queueEmail(db, hbot, { clientId: client.id });
      expect(await deliverEmail(again, { withDb: (fn) => fn(db), sender })).toBe('blocked');

      // Fixing the address clears the client flag (the old address stays suppressed).
      await c.query(`UPDATE clients SET email = 'fixed@example.com' WHERE id = $1`, [client.id]);
      expect((await c.query(`SELECT email_invalid_at FROM clients WHERE id = $1`, [client.id])).rows[0].email_invalid_at).toBeNull();
      const fixed = await queueEmail(db, hbot, { clientId: client.id });
      expect(await deliverEmail(fixed, { withDb: (fn) => fn(db), sender })).toBe('sent');

      // Delivery event for a sent email.
      const del = parseSesEvent(JSON.stringify({ eventType: 'Delivery', mail: { messageId: 'ses-2', tags: { clinic: [hbot], message: [fixed] } }, delivery: { timestamp: '2026-12-10T03:00:05Z' } }))!;
      expect((await applySesEvent(db, hbot, del)).messageUpdated).toBe(true);
      expect((await c.query(`SELECT status FROM messages WHERE id = $1`, [fixed])).rows[0].status).toBe('delivered');
    });
  });

  it('a spam complaint opts the person out of all email', async () => {
    await inClinic(hbot, async (c, db) => {
      const client = (await c.query(`SELECT id FROM clients WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1 OFFSET 2`)).rows[0];
      await c.query(`UPDATE clients SET email = 'complain@example.com' WHERE id = $1`, [client.id]);
      const id = await queueEmail(db, hbot, { clientId: client.id });
      const ev = parseSesEvent(JSON.stringify({ eventType: 'Complaint', mail: { messageId: 'ses-x', tags: { clinic: [hbot], message: [id] } }, complaint: { complainedRecipients: [{ emailAddress: 'complain@example.com' }] } }))!;
      expect((await applySesEvent(db, hbot, ev)).suppressed).toBe(1);
      const consents = (await c.query(`SELECT purpose FROM consents WHERE client_id = $1 AND channel = 'email' AND status = 'withdrawn' AND captured_via = 'email_complaint'`, [client.id])).rows.map((r) => r.purpose).sort();
      expect(consents).toEqual(['marketing', 'transactional']);
    });
  });

  it('unsubscribing from offers stops queued offers but keeps booking emails', async () => {
    await inClinic(hbot, async (c, db) => {
      const client = (await c.query(`SELECT id FROM clients WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1 OFFSET 3`)).rows[0];
      await c.query(`UPDATE clients SET email = 'unsub@example.com' WHERE id = $1`, [client.id]);
      const offer = await queueEmail(db, hbot, { clientId: client.id, purpose: 'marketing', recipe: 'win_back' });
      const service = await queueEmail(db, hbot, { clientId: client.id });
      await recordEmailOptOut(db, { clinicId: hbot, clientId: client.id, scope: 'marketing', via: 'unsubscribe_link' });
      expect((await c.query(`SELECT status FROM messages WHERE id = $1`, [offer])).rows[0].status).toBe('rejected');
      const { sender } = fakeSender();
      expect(await deliverEmail(service, { withDb: (fn) => fn(db), sender })).toBe('sent');
      await recordEmailOptOut(db, { clinicId: hbot, clientId: client.id, scope: 'all', via: 'unsubscribe_link' });
      const after = await queueEmail(db, hbot, { clientId: client.id });
      expect(await deliverEmail(after, { withDb: (fn) => fn(db), sender })).toBe('blocked');
    });
  });

  it('drops a reminder whose booking has already started', async () => {
    await inClinic(hbot, async (c, db) => {
      const b = (await c.query(`SELECT id, client_id FROM bookings WHERE status = 'booked' ORDER BY starts_at LIMIT 1`)).rows[0];
      if (!b) return;
      await c.query(`UPDATE clients SET email = 'late@example.com' WHERE id = $1`, [b.client_id]);
      await c.query(`UPDATE bookings SET starts_at = $2, ends_at = $2::timestamptz + interval '1 hour' WHERE id = $1`, [b.id, new Date(NOON_BNE.getTime() - 1800e3)]);
      const id = await queueEmail(db, hbot, { clientId: b.client_id, recipe: 'reminder', bookingId: b.id });
      const { sent, sender } = fakeSender();
      const r = await sendDueMessages({ withDb: (fn) => fn(db), email: sender }, { now: NOON_BNE });
      expect(sent.find((s) => s.tags.message === id)).toBeUndefined();
      expect(r.stopped).toBeGreaterThan(0);
      expect((await c.query(`SELECT status FROM messages WHERE id = $1`, [id])).rows[0].status).toBe('rejected');
    });
  });

  it('keeps each clinic’s suppression list to itself', async () => {
    await inClinic(hbot, async (c) => {
      await c.query(`INSERT INTO email_suppressions (clinic_id, email, reason) VALUES ($1, 'only-hbot@example.com', 'bounce')`, [hbot]);
    });
    await inClinic(cryo, async (c) => {
      await expect(c.query(`INSERT INTO email_suppressions (clinic_id, email, reason) VALUES ($1, 'x@example.com', 'bounce')`, [hbot])).rejects.toThrow();
    });
    await inClinic(cryo, async (c) => {
      expect((await c.query(`SELECT count(*)::int AS n FROM email_suppressions WHERE clinic_id <> $1`, [cryo])).rows[0].n).toBe(0);
    });
  });
});

describe('demo recipient limit', () => {
  it('only really emails allowed domains when EMAIL_ONLY_TO_DOMAINS is set', async () => {
    const { allowedDomains, recipientAllowed } = await import('@/lib/email/sender');
    const d = allowedDomains({ EMAIL_ONLY_TO_DOMAINS: ' @Tendwise.com.au, example.org ' });
    expect(d).toEqual(['tendwise.com.au', 'example.org']);
    expect(recipientAllowed('zb@tendwise.com.au', d)).toBe(true);
    expect(recipientAllowed('a@mail.example.org', d)).toBe(true);
    expect(recipientAllowed('sam1@example.com', d)).toBe(false);
    expect(recipientAllowed('x@eviltendwise.com.au', d)).toBe(false);
    expect(recipientAllowed('anyone@x.com', allowedDomains({}))).toBe(true);
  });
});
