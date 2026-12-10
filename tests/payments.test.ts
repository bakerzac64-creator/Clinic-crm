/**
 * Card payments: reading bank and provider exports, matching payments to
 * appointments, the "match card payments" to-do, takings, and tenant isolation.
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import type { Db } from '@/lib/db';
import { detectColumns, splitCsvLine } from '@/lib/payments/columns';
import { cleanCardType, lastFour, parsePaymentsCsv } from '@/lib/payments/csv';
import { autoPick, rankCandidates, type Candidate } from '@/lib/payments/match';
import { loadTakings, loadUnmatched, matchPayment, recordPayments } from '@/lib/payments/record';

const TZ = 'Australia/Brisbane';
const fixture = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8');

describe('reading payment exports', () => {
  it('reads a bank merchant report: skips the title lines, declines, card checks and the totals row', () => {
    const p = parsePaymentsCsv(fixture('payments-bank-FAKE.csv'), TZ);
    expect(p.missing).toEqual([]);
    expect(p.rows.map((r) => [r.amountCents, r.kind, r.cardType, r.cardLast4])).toEqual([
      [10500, 'payment', 'Visa', '1234'],
      [5500, 'payment', 'Mastercard', '9876'],
      [-10500, 'refund', 'Visa', '1234'],
      [105000, 'payment', 'Amex', '0005'],
    ]);
    expect(p.skipped).toBe(3); // declined, pre-auth, totals
    expect(p.rows[0].paidAt.toISOString()).toBe('2026-12-02T00:52:00.000Z'); // 10:52 Brisbane
    // No reference in this export: fingerprints are stable, so a re-upload is recognised.
    expect(parsePaymentsCsv(fixture('payments-bank-FAKE.csv'), TZ).rows.map((r) => r.externalId)).toEqual(p.rows.map((r) => r.externalId));
    expect(new Set(p.rows.map((r) => r.externalId)).size).toBe(4);
  });

  it('reads a Square export with its own column names and customer names', () => {
    const p = parsePaymentsCsv(fixture('payments-square-FAKE.csv'), TZ);
    expect(p.rows.map((r) => [r.externalId, r.amountCents, r.cardLast4, r.terminal, r.clientName])).toEqual([
      ['FAKEtxn001', 8000, '1111', 'Front desk', 'Sam Example'],
      ['FAKEtxn002', 52500, '2222', 'Front desk', null],
    ]);
  });

  it('never keeps more than the last 4 digits of a card', () => {
    expect(lastFour('4564 7100 0000 1234')).toBe('1234');
    expect(lastFour('XXXX-XXXX-XXXX-9876')).toBe('9876');
    expect(lastFour('...0005')).toBe('0005');
    expect(lastFour('12')).toBeNull();
    expect(cleanCardType('4564710000001234')).toBeNull();
    expect(cleanCardType('EFTPOS CHQ')).toBe('eftpos');
    const p = parsePaymentsCsv('Date,Amount,Card number\n01/12/2026 9:00am,$10.00,4564710000001234\n', TZ);
    expect(JSON.stringify(p.rows)).not.toContain('456471');
  });

  it('uses the columns a person picked over the guesses', () => {
    const csv = 'When,Paid,Thing\n01/12/2026 10:00,$55.00,x\n';
    expect(parsePaymentsCsv(csv, TZ).missing.length).toBeGreaterThan(0);
    const p = parsePaymentsCsv(csv, TZ, { datetime: 0, amount: 1 });
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].amountCents).toBe(5500);
  });

  it('the browser-side header reader agrees with the server', () => {
    expect(splitCsvLine('"Date","Amount, AUD",Card Type')).toEqual(['Date', 'Amount, AUD', 'Card Type']);
    expect(detectColumns(['Transaction Date', 'Transaction Time', 'Card Type', 'Card Number', 'Amount'])).toEqual({ date: 0, time: 1, cardType: 2, card: 3, amount: 4 });
  });
});

describe('matching a payment to an appointment', () => {
  const at = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 2, h - 10, m)); // Brisbane wall clock
  const booking = (id: string, name: string, h: number, price: number | null, paid = false): Candidate => ({
    kind: 'booking', id, clientId: `c-${id}`, clientName: name, at: at(h), endsAt: at(h, 50), priceCents: price, paid, label: '50 min',
  });

  it('matches when exactly one unpaid appointment has that price around that time', () => {
    const c = [booking('a', 'Sam Example', 10, 10500), booking('b', 'Alex Example', 11, 5500)];
    expect(autoPick({ paidAt: at(10, 52), amountCents: 10500 }, c)?.id).toBe('a');
    expect(autoPick({ paidAt: at(11, 58), amountCents: 5500 }, c)?.id).toBe('b');
  });

  it('leaves it for a person when two appointments fit, or none, or it was already paid', () => {
    const two = [booking('a', 'Sam Example', 10, 10500), booking('b', 'Alex Example', 10, 10500)];
    expect(autoPick({ paidAt: at(10, 52), amountCents: 10500 }, two)).toBeNull();
    expect(autoPick({ paidAt: at(10, 52), amountCents: 9900 }, two)).toBeNull();
    expect(autoPick({ paidAt: at(16), amountCents: 10500 }, [booking('a', 'Sam Example', 10, 10500)])).toBeNull(); // too long after
    expect(autoPick({ paidAt: at(10, 52), amountCents: 10500 }, [booking('a', 'Sam Example', 10, 10500, true)])).toBeNull();
  });

  it('a customer name on the payment settles a tie, and stops a wrong guess', () => {
    const two = [booking('a', 'Sam Example', 10, 10500), booking('b', 'Alex Example', 10, 10500)];
    expect(autoPick({ paidAt: at(10, 52), amountCents: 10500, clientName: 'alex example' }, two)?.id).toBe('b');
    const one = [booking('a', 'Sam Example', 10, 10500), booking('b', 'Alex Example', 11, 5500)];
    expect(autoPick({ paidAt: at(10, 52), amountCents: 10500, clientName: 'Alex Example' }, one)).toBeNull();
  });

  it('lists the best guesses first', () => {
    const c = [booking('far', 'Far', 8, 10500), booking('cheap', 'Cheap', 10, 5500), booking('fit', 'Fit', 10, 10500)];
    expect(rankCandidates({ paidAt: at(10, 52), amountCents: 10500 }, c).map((x) => x.id)).toEqual(['fit', 'far', 'cheap']);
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

d('payments in the database', () => {
  it('stores, de-duplicates, auto-matches the sure ones and raises one to-do for the rest', async () => {
    await asTenant(hbot, async (db) => {
      await db.query('DELETE FROM payments');
      // A completed, unpaid, full-price booking at a quiet time to pay for.
      const b = (await db.one<{ id: string; client_id: string; starts_at: Date; price_cents: number }>(
        `SELECT b.id, b.client_id, b.starts_at, b.price_cents FROM bookings b
         WHERE b.status = 'completed' AND b.price_cents IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM bookings o WHERE o.id <> b.id AND o.status <> 'cancelled' AND o.price_cents = b.price_cents
                           AND o.starts_at BETWEEN b.starts_at - interval '6 hours' AND b.starts_at + interval '6 hours')
           AND NOT EXISTS (SELECT 1 FROM pack_purchases pp WHERE pp.purchased_at BETWEEN b.starts_at - interval '14 hours' AND b.starts_at + interval '14 hours')
         ORDER BY b.starts_at DESC LIMIT 1`,
      ))!;
      const paidAt = new Date(b.starts_at.getTime() + 55 * 60000);
      const events = [
        { externalId: 'T1', paidAt, amountCents: b.price_cents, kind: 'payment' as const, cardType: 'Visa', cardLast4: '4242', terminal: null },
        { externalId: 'T2', paidAt, amountCents: 1234, kind: 'payment' as const, cardType: 'Visa', cardLast4: '1111', terminal: null },
      ];
      const s1 = await recordPayments(db, hbot, events, { provider: 'nab', via: 'csv' });
      expect(s1).toMatchObject({ created: 2, matched: 1, unmatched: 1, duplicates: 0 });
      const t1 = await db.one<{ client_id: string; booking_id: string; matched: string }>(`SELECT client_id, booking_id, matched FROM payments WHERE external_id = 'T1'`);
      expect(t1).toEqual({ client_id: b.client_id, booking_id: b.id, matched: 'auto' });

      // The same export again changes nothing.
      expect(await recordPayments(db, hbot, events, { provider: 'nab', via: 'csv' })).toMatchObject({ created: 0, duplicates: 2 });

      const tasks = await db.query<{ title: string }>(`SELECT title FROM tasks WHERE done_at IS NULL AND title LIKE 'Match % card payment%'`);
      expect(tasks.map((t) => t.title)).toEqual(['Match 1 card payment to clients (Payments page)']);

      // A refund on the same card goes to the same client.
      await recordPayments(db, hbot, [{ externalId: 'R1', paidAt: new Date(paidAt.getTime() + 86_400_000), amountCents: -b.price_cents, kind: 'refund', cardType: 'Visa', cardLast4: '4242', terminal: null }], { provider: 'nab', via: 'csv' });
      expect((await db.one<{ client_id: string }>(`SELECT client_id FROM payments WHERE external_id = 'R1'`))!.client_id).toBe(b.client_id);

      // The odd one waits; marking it "not a client payment" ticks off the to-do.
      const [u] = await loadUnmatched(db);
      expect(u.amount_cents).toBe(1234);
      const userId = (await db.one<{ id: string }>(`SELECT user_id AS id FROM memberships LIMIT 1`))!.id;
      expect(await matchPayment(db, hbot, u.id, { kind: 'ignore' }, userId)).toBe(true);
      expect(await db.query(`SELECT 1 FROM tasks WHERE done_at IS NULL AND title LIKE 'Match % card payment%'`)).toHaveLength(0);

      // Undo puts a payment back in the queue, and a person can match it to the booking.
      const t1id = (await db.one<{ id: string }>(`SELECT id FROM payments WHERE external_id = 'T1'`))!.id;
      await matchPayment(db, hbot, t1id, { kind: 'clear' }, userId);
      expect((await loadUnmatched(db)).map((x) => x.id)).toEqual([t1id]);
      expect((await loadUnmatched(db))[0].suggestions[0]).toMatchObject({ id: b.id, exact: true });
      await matchPayment(db, hbot, t1id, { kind: 'booking', id: b.id }, userId);
      expect((await db.one<{ matched: string }>(`SELECT matched FROM payments WHERE id = $1`, [t1id]))!.matched).toBe('manual');
    });
  });

  it('adds up takings, leaving out payments marked as not a client payment', async () => {
    await asTenant(hbot, async (db) => {
      await db.query('DELETE FROM payments');
      const now = new Date();
      await recordPayments(db, hbot, [
        { externalId: 'K1', paidAt: new Date(now.getTime() - 60000), amountCents: 10000, kind: 'payment', cardType: null, cardLast4: null, terminal: null },
        { externalId: 'K2', paidAt: new Date(now.getTime() - 60000), amountCents: 2500, kind: 'payment', cardType: null, cardLast4: null, terminal: null },
      ], { provider: 'square', via: 'csv' });
      const k2 = (await db.one<{ id: string }>(`SELECT id FROM payments WHERE external_id = 'K2'`))!.id;
      const userId = (await db.one<{ id: string }>(`SELECT user_id AS id FROM memberships LIMIT 1`))!.id;
      await matchPayment(db, hbot, k2, { kind: 'ignore' }, userId);
      const t = await loadTakings(db, TZ, now);
      expect(t.todayCents).toBe(10000);
      expect(t.weekCents).toBe(10000);
    });
  });

  it('one clinic never sees another clinic’s payments', async () => {
    await asTenant(hbot, async (db) => {
      await recordPayments(db, hbot, [{ externalId: 'ISO1', paidAt: new Date(), amountCents: 100, kind: 'payment', cardType: null, cardLast4: null, terminal: null }], { provider: 'nab', via: 'csv' });
      expect((await db.query(`SELECT DISTINCT clinic_id FROM payments`)).map((r) => (r as { clinic_id: string }).clinic_id)).toEqual([hbot]);
      await expect(db.query(
        `INSERT INTO payments (clinic_id, provider, external_id, paid_at, amount_cents) VALUES ($1, 'nab', 'X', now(), 1)`, [cryo],
      )).rejects.toThrow(/row-level security/);
    });
    await asTenant(cryo, async (db) => {
      expect(await db.query(`SELECT 1 FROM payments WHERE external_id = 'ISO1'`)).toHaveLength(0);
    });
  });
});
