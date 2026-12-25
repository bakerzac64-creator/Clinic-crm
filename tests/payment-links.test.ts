/**
 * Automatic payment links: Square (webhook + catch-up sync) and NAB's daily
 * EB165 file (reader + SFTP collection). Square and NAB are faked; nothing
 * leaves the machine.
 */
import { createHmac } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import type { Db } from '@/lib/db';
import { looksLikeNabFile, parseNabFile } from '@/lib/payments/nab-file';
import { syncNabFile, saveNabLink, type SftpLike } from '@/lib/payments/nab-link';
import { paymentToEvent, refundToEvent, verifySquareSignature, type SquareConfig, type SquarePayment } from '@/lib/payments/square';
import { handleSquareEvent, loadSquareLink, saveSquareConnection, syncSquare } from '@/lib/payments/square-link';

const TZ = 'Australia/Brisbane';

/** One EB165 transaction (D) line, fields placed at NAB's columns. */
function dLine(o: { date: string; time: string; amount: number; code?: string; msg?: string; card?: string; rrn?: string; cash?: number }) {
  const line = Array(168).fill(' ');
  const put = (col: number, len: number, v: string) => { v.padEnd(len).slice(0, len).split('').forEach((ch, i) => { line[col - 1 + i] = ch; }); };
  const num = (col: number, len: number, n: number) => put(col, len, String(n).padStart(len, '0'));
  line[0] = 'D';
  put(2, 8, o.date); num(10, 5, 1); num(15, 5, 1); put(20, 15, '000000000123456'); put(35, 8, 'T0000001');
  put(43, 4, o.msg ?? '0200'); put(47, 19, o.card ?? '456471XXXXXX1234'); put(66, 6, o.code ?? '003000');
  num(72, 12, o.amount); put(84, 6, '000000'); put(90, 6, o.time); put(96, 8, o.date); put(104, 12, o.rrn ?? '');
  put(116, 20, 'FAKE CLINIC'); put(136, 20, 'FAKE ST'); num(156, 12, o.cash ?? 0);
  return line.join('');
}
function nabFile(d: string[]) {
  return [`H${'FAKE CLINIC PTY LTD'.padEnd(30)}20261202`, ...d, `T${'FAKE CLINIC PTY LTD'.padEnd(30)}${String(d.length).padStart(10, '0')}`].join('\r\n');
}

describe('NAB daily file (EB165)', () => {
  it('reads purchases and refunds, skips reversals and cash out, and keeps only the last 4 digits', () => {
    const text = nabFile([
      dLine({ date: '20261202', time: '105200', amount: 10500, rrn: '000000000101' }),
      dLine({ date: '20261202', time: '115800', amount: 5500, code: '001000', card: '535310XXXXXX9876', rrn: '000000000102' }),
      dLine({ date: '20261202', time: '120300', amount: 10500, msg: '0420', rrn: '000000000103' }), // reversal
      dLine({ date: '20261202', time: '121000', amount: 5000, code: '011000', rrn: '000000000104' }), // cash out
      dLine({ date: '20261202', time: '141500', amount: 10500, code: '200030', rrn: '000000000105' }), // refund
      dLine({ date: '20261202', time: '150100', amount: 15500, code: '091000', cash: 5000, rrn: '000000000106' }), // purchase + cash out
    ]);
    expect(looksLikeNabFile(text)).toBe(true);
    const p = parseNabFile(text, TZ);
    expect(p.rows.map((r) => [r.amountCents, r.kind, r.cardType, r.cardLast4])).toEqual([
      [10500, 'payment', 'Credit card', '1234'],
      [5500, 'payment', 'eftpos', '9876'],
      [-10500, 'refund', 'Credit card', '1234'],
      [10500, 'payment', 'eftpos', '1234'],
    ]);
    expect(p.skipped).toBe(2);
    expect(p.rows[0].paidAt.toISOString()).toBe('2026-12-02T00:52:00.000Z');
    expect(p.rows[0].externalId).toBe('rrn:T0000001:000000000101');
    expect(JSON.stringify(p.rows)).not.toContain('456471');
    expect(looksLikeNabFile('Date,Amount\n1/12/2026,5')).toBe(false);
  });
});

describe('Square', () => {
  it('checks webhook signatures (URL + body, HMAC-SHA256, base64)', () => {
    const body = '{"type":"payment.created"}';
    const url = 'https://app.example.com/api/inbound/square';
    const sig = createHmac('sha256', 'key123').update(url + body).digest('base64');
    expect(verifySquareSignature('key123', url, body, sig)).toBe(true);
    expect(verifySquareSignature('key123', url, body + ' ', sig)).toBe(false);
    expect(verifySquareSignature('other', url, body, sig)).toBe(false);
    expect(verifySquareSignature('key123', url, body, null)).toBe(false);
  });

  it('keeps completed payments only, with card brand and last 4', () => {
    const p: SquarePayment = { id: 'P1', created_at: '2026-12-02T00:52:00Z', status: 'COMPLETED', total_money: { amount: 10500, currency: 'AUD' },
      card_details: { card: { card_brand: 'VISA', last_4: '4242' } }, source_type: 'CARD' };
    expect(paymentToEvent(p)).toMatchObject({ externalId: 'P1', amountCents: 10500, cardType: 'Visa', cardLast4: '4242', kind: 'payment' });
    expect(paymentToEvent({ ...p, status: 'APPROVED' })).toBeNull();
    expect(paymentToEvent({ ...p, status: 'FAILED' })).toBeNull();
    expect(refundToEvent({ id: 'R1', payment_id: 'P1', status: 'COMPLETED', created_at: '2026-12-03T00:00:00Z', amount_money: { amount: 10500, currency: 'AUD' } }, p))
      .toMatchObject({ externalId: 'refund:R1', amountCents: -10500, cardLast4: '4242', kind: 'refund' });
  });
});

loadEnv();
const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
let app: pg.Pool;
let hbot: string;
let cryo: string;

async function asTenant<T>(clinicId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.clinic_id', $1, true)", [clinicId]);
    return await fn({
      query: async (sql, params) => (await c.query(sql, params)).rows,
      one: async (sql, params) => (await c.query(sql, params)).rows[0] ?? null,
    });
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

if (url) {
  beforeAll(async () => {
    app = new pg.Pool({ connectionString: url });
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    const rows = (await admin.query(`SELECT id, name FROM clinics WHERE name LIKE '%(Demo)'`)).rows;
    await admin.end();
    hbot = rows.find((r) => r.name.startsWith('Hyperbaric')).id;
    cryo = rows.find((r) => r.name.startsWith('Northside')).id;
  });
  afterAll(async () => app?.end());
}

const cfg: SquareConfig = { appId: 'app', appSecret: 'secret', webhookKey: 'k', base: 'https://square.test' };

/** A pretend Square API: records calls and answers from fixed data. */
function fakeSquare(data: { payments?: SquarePayment[]; customer?: Record<string, string> }) {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    calls.push(u.pathname);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/oauth2/token') return json({ access_token: 'new-token', refresh_token: 'r2', expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(), merchant_id: 'M1' });
    if (u.pathname === '/v2/payments') return json({ payments: data.payments ?? [] });
    if (u.pathname === '/v2/refunds') return json({ refunds: [] });
    if (u.pathname.startsWith('/v2/customers/')) return json({ customer: data.customer ?? {} });
    if (u.pathname.startsWith('/v2/payments/')) return json({ payment: data.payments?.[0] });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}

d('live links in the database', () => {
  it('a Square payment from a known customer lands on their appointment; a repeat webhook adds nothing', async () => {
    await asTenant(hbot, async (db) => {
      await db.query('DELETE FROM payments');
      const b = (await db.one<{ id: string; client_id: string; ends_at: Date; email: string | null; first_name: string; last_name: string | null }>(
        `SELECT b.id, b.client_id, b.ends_at, c.email, c.first_name, c.last_name FROM bookings b JOIN clients c ON c.id = b.client_id
         WHERE b.status = 'completed' AND b.price_cents IS NOT NULL AND c.email IS NOT NULL
           -- Only this appointment around the payment time: a same-day pack sale or second visit would make the match ambiguous.
           AND NOT EXISTS (SELECT 1 FROM bookings o WHERE o.client_id = b.client_id AND o.id <> b.id AND o.status <> 'cancelled'
                           AND o.starts_at BETWEEN b.starts_at - interval '1 day' AND b.starts_at + interval '1 day')
           AND NOT EXISTS (SELECT 1 FROM pack_purchases pp WHERE pp.client_id = b.client_id
                           AND pp.purchased_at BETWEEN b.starts_at - interval '1 day' AND b.starts_at + interval '1 day')
         ORDER BY b.starts_at DESC LIMIT 1`,
      ))!;
      await saveSquareConnection(db, hbot, { accessToken: 'tok', refreshToken: 'ref', expiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString(), merchantId: 'M-TEST' });
      expect(await loadSquareLink(db)).toMatchObject({ status: 'connected', merchantId: 'M-TEST' });

      // The webhook finds the clinic by merchant, through the definer function.
      expect((await db.one<{ id: string }>(`SELECT clinic_id_for_payment_account('square', 'M-TEST') AS id`))!.id).toBe(hbot);

      // Paid a different amount (a tip, say): still theirs, because Square knows who paid.
      const pay: SquarePayment = { id: 'SQ-1', created_at: new Date(b.ends_at.getTime() + 5 * 60000).toISOString(), status: 'COMPLETED',
        total_money: { amount: 12345, currency: 'AUD' }, card_details: { card: { card_brand: 'MASTERCARD', last_4: '5555' } }, customer_id: 'CUST1' };
      const sq = fakeSquare({ payments: [pay], customer: { given_name: 'X', email_address: b.email! } });
      const ev = { merchant_id: 'M-TEST', type: 'payment.created', data: { type: 'payment', id: 'SQ-1', object: { payment: pay } } };
      expect(await handleSquareEvent(db, hbot, cfg, ev, sq.f)).toBe('recorded');
      expect(await handleSquareEvent(db, hbot, cfg, ev, sq.f)).toBe('skipped');
      const row = await db.one<{ client_id: string; booking_id: string; via: string; card_type: string }>(`SELECT client_id, booking_id, via, card_type FROM payments WHERE external_id = 'SQ-1'`);
      expect(row).toEqual({ client_id: b.client_id, booking_id: b.id, via: 'live', card_type: 'Mastercard' });

      // Catch-up sync sees the same payment again and adds nothing.
      const st = await syncSquare(db, hbot, cfg, sq.f);
      expect(st).toMatchObject({ created: 0, duplicates: 1 });

      // Revoked in Square: the link switches off.
      expect(await handleSquareEvent(db, hbot, cfg, { merchant_id: 'M-TEST', type: 'oauth.authorization.revoked' }, sq.f)).toBe('disconnected');
      expect((await loadSquareLink(db))?.status).toBe('not_connected');
    });
  });

  it('refreshes a Square token that is close to expiry before using it', async () => {
    await asTenant(hbot, async (db) => {
      await saveSquareConnection(db, hbot, { accessToken: 'old', refreshToken: 'ref', expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), merchantId: 'M-TEST2' });
      const sq = fakeSquare({ payments: [] });
      await syncSquare(db, hbot, cfg, sq.f);
      expect(sq.calls[0]).toBe('/oauth2/token');
    });
  });

  it('another clinic can’t be found through someone else’s Square merchant id', async () => {
    await asTenant(hbot, async (db) => {
      await saveSquareConnection(db, hbot, { accessToken: 't', refreshToken: 'r', expiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString(), merchantId: 'M-ISO' });
    });
    await asTenant(cryo, async (db) => {
      expect(await db.query(`SELECT 1 FROM integrations WHERE type = 'square'`)).toHaveLength(0);
    });
  });

  it('collects new NAB files over SFTP once each, and records the payments', async () => {
    await asTenant(hbot, async (db) => {
      await db.query('DELETE FROM payments');
      await saveNabLink(db, hbot, { host: 'sftp.nab.test', port: 22, username: 'clinic1', folder: '/out' });
      const files: Record<string, string> = {
        'EB165_20261202.txt': nabFile([dLine({ date: '20261202', time: '105200', amount: 4321, rrn: '000000000201' })]),
        'EB165_20261203.txt': nabFile([dLine({ date: '20261203', time: '095000', amount: 4322, rrn: '000000000202' })]),
      };
      const got: string[] = [];
      const fake = (): SftpLike => ({
        connect: async () => undefined,
        list: async () => Object.keys(files).map((name, i) => ({ name, type: '-', size: 500, modifyTime: i })),
        get: async (p: string) => { got.push(p); return Buffer.from(files[p.split('/').pop()!]); },
        end: async () => undefined,
      });
      const first = await syncNabFile(db, hbot, { client: fake, privateKey: 'KEY', tz: TZ });
      expect(first).toMatchObject({ created: 2 });
      expect(got).toEqual(['/out/EB165_20261202.txt', '/out/EB165_20261203.txt']);
      const again = await syncNabFile(db, hbot, { client: fake, privateKey: 'KEY', tz: TZ });
      expect(again).toMatchObject({ created: 0, rows: 0 });
      expect(got).toHaveLength(2);
      const rows = await db.query<{ via: string; provider: string }>(`SELECT DISTINCT via, provider FROM payments`);
      expect(rows).toEqual([{ via: 'file', provider: 'nab' }]);

      // No key set up: it says so instead of failing silently.
      expect(await syncNabFile(db, hbot, { client: fake, privateKey: null, tz: TZ })).toBeNull();
      expect((await db.one<{ last_error: string }>(`SELECT last_error FROM integrations WHERE type = 'nab_file'`))!.last_error).toMatch(/key/);
    });
  });
});
