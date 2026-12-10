/**
 * "Bookings won": which text-back chats count as winning a new client's first booking,
 * matched across client records by email or mobile, and the summary on the dashboard.
 * The database part runs inside a transaction that is rolled back.
 */
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../scripts/env';
import { withTenant, type Db } from '@/lib/db';
import { loadBookingsWon, parsePeriod, summarise, timeToBook, type Chat, type Win } from '@/lib/bookings-won';

const H = 3_600_000;
const DAY = 24 * H;

describe('bookings won helpers', () => {
  it('reads the period, defaulting to 30 days', () => {
    expect(parsePeriod(undefined)).toBe(30);
    expect(parsePeriod('90')).toBe(90);
    expect(parsePeriod('all')).toBeNull();
    expect(parsePeriod('12')).toBe(30);
  });

  it('says how long they took to book', () => {
    const t = new Date('2026-12-01T00:00:00Z');
    expect(timeToBook(t, new Date(t.getTime() + 20 * 60_000))).toBe('20 min');
    expect(timeToBook(t, new Date(t.getTime() + 5 * H))).toBe('5 h');
    expect(timeToBook(t, new Date(t.getTime() + 3 * DAY))).toBe('3 days');
  });

  it('summarises chats, wins, people still deciding and revenue', () => {
    const now = new Date('2026-12-10T00:00:00Z');
    const at = (days: number) => new Date(now.getTime() - days * DAY);
    const chats: Chat[] = [
      { id: 'a', trigger: 'enquiry', chatAt: at(20), won: true },
      { id: 'b', trigger: 'missed_call', chatAt: at(10), won: true },
      { id: 'c', trigger: 'missed_call', chatAt: at(3), won: false }, // still inside 14 days
      { id: 'd', trigger: 'enquiry', chatAt: at(25), won: false },
    ];
    const win = (chatId: string, chatAt: Date, hours: number, revenueCents: number) =>
      ({ chatId, chatAt, bookedAt: new Date(chatAt.getTime() + hours * H), revenueCents }) as Win;
    const s = summarise(chats, [win('a', at(20), 2, 10500), win('b', at(10), 30, 80000)], now);
    expect(s).toMatchObject({ chats: 4, won: 2, rate: 0.5, revenueCents: 90500, deciding: 1, medianHoursToBook: 16 });
    expect(s.byTrigger).toEqual({ enquiry: { chats: 2, won: 1 }, missed_call: { chats: 2, won: 1 } });
    expect(summarise([], [], now)).toMatchObject({ chats: 0, won: 0, rate: null, medianHoursToBook: null });
  });
});

loadEnv();
const d = process.env.DATABASE_URL ? describe : describe.skip;

class Rollback extends Error {}

d('bookings won (database)', () => {
  it('counts a new person’s first booking within 14 days, across matching records, once', async () => {
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
    await admin.connect();
    const hbot = (await admin.query(`SELECT id FROM clinics WHERE name = 'Hyperbaric O2 Health (Demo)'`)).rows[0].id as string;
    await admin.end();

    const tag = Math.random().toString(36).slice(2, 8);
    const now = Date.now();
    let result: Awaited<ReturnType<typeof loadBookingsWon>> | null = null;
    const ids: Record<string, string> = {};
    await withTenant({ clinicId: hbot, userId: null }, async (db: Db) => {
      const client = async (first: string, phone: string | null, email: string | null, createdAt: number) =>
        (await db.one<{ id: string }>(
          `INSERT INTO clients (clinic_id, first_name, phone_e164, email, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [hbot, first, phone, email, new Date(createdAt)]))!.id;
      const chat = async (clientId: string, trigger: string, at: number) =>
        (await db.one<{ id: string }>(
          `INSERT INTO conversations (clinic_id, client_id, trigger, status, created_at) VALUES ($1, $2, $3, 'closed', $4) RETURNING id`,
          [hbot, clientId, trigger, new Date(at)]))!.id;
      const booking = async (clientId: string, bookedAt: number, startsAt: number, status = 'completed', price = 10500) =>
        (await db.one<{ id: string }>(
          `INSERT INTO bookings (clinic_id, client_id, starts_at, ends_at, status, price_cents, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [hbot, clientId, new Date(startsAt), new Date(startsAt + H), status, price, new Date(bookedAt)]))!.id;
      const mob = (n: number) => `+614999${tag.replace(/\D/g, '').padEnd(3, '7').slice(0, 3)}${String(n).padStart(2, '0')}`;

      // 1. Enquiry; Fresha later brings the same person in as a separate record (same email). Won.
      const t1 = now - 20 * DAY;
      const c1 = await client('Won', mob(1), `won.${tag}@example.com`, t1);
      ids.chat1 = await chat(c1, 'enquiry', t1);
      const f1 = await client('Won Fresha', null, `WON.${tag}@example.com`, t1 + DAY);
      await booking(f1, t1 + 2 * DAY - H, t1 + 2 * DAY, 'cancelled'); // cancelled first: doesn't count
      ids.booking1 = await booking(f1, t1 + 2 * DAY, t1 + 4 * DAY);
      await booking(f1, t1 + 5 * DAY, t1 + 9 * DAY);
      await db.query(`INSERT INTO payments (clinic_id, provider, external_id, paid_at, amount_cents, client_id, matched)
                      VALUES ($1, 'nab', $2, $3, 25000, $4, 'auto')`, [hbot, `T-${tag}`, new Date(t1 + 4 * DAY), f1]);
      // A second chat with the same person later doesn't win the same booking again (they'd booked by then).
      ids.chat1b = await chat(c1, 'missed_call', t1 + 3 * DAY);

      // 2. Missed call, booked on day 15: too late.
      const t2 = now - 30 * DAY;
      const c2 = await client('Late', mob(2), null, t2);
      ids.chat2 = await chat(c2, 'missed_call', t2);
      await booking(c2, t2 + 15 * DAY, t2 + 16 * DAY);

      // 3. Existing client (booked before the chat): not a new person, not counted at all.
      const t3 = now - 10 * DAY;
      const c3 = await client('Regular', mob(3), `reg.${tag}@example.com`, t3 - 60 * DAY);
      await booking(c3, t3 - 40 * DAY, t3 - 39 * DAY);
      ids.chat3 = await chat(c3, 'enquiry', t3);
      await booking(c3, t3 + DAY, t3 + 2 * DAY);

      // 4. Shares a family phone with someone who books, but their emails differ: not the same person.
      const t4 = now - 5 * DAY;
      const c4 = await client('Kid', mob(4), `kid.${tag}@example.com`, t4);
      ids.chat4 = await chat(c4, 'enquiry', t4);
      const parent = await client('Parent', mob(4), `parent.${tag}@example.com`, t4 + DAY);
      await booking(parent, t4 + DAY, t4 + 2 * DAY);

      // 5. Missed call with no email; Fresha booking under the same mobile: won, still upcoming.
      const t5 = now - 2 * DAY;
      const c5 = await client('New caller', mob(5), null, t5);
      ids.chat5 = await chat(c5, 'missed_call', t5);
      const f5 = await client('Jess', mob(5), `jess.${tag}@example.com`, t5 + H);
      ids.booking5 = await booking(f5, t5 + 3 * H, now + 3 * DAY, 'booked');

      result = await loadBookingsWon(db, new Date(now - 60 * DAY));
      throw new Rollback();
    }).catch((e) => { if (!(e instanceof Rollback)) throw e; });

    const r = result!;
    const chat = (id: string) => r.chats.find((c) => c.id === id);
    const win = (id: string) => r.wins.find((w) => w.chatId === id);
    expect(chat(ids.chat1)?.won).toBe(true);
    expect(win(ids.chat1)).toMatchObject({ bookingId: ids.booking1, trigger: 'enquiry', visits: 2, paidCents: 25000, valueCents: 21000, revenueCents: 25000 });
    expect(chat(ids.chat1b)).toBeUndefined();
    expect(chat(ids.chat2)?.won).toBe(false);
    expect(chat(ids.chat3)).toBeUndefined();
    expect(chat(ids.chat4)?.won).toBe(false);
    expect(win(ids.chat5)).toMatchObject({ bookingId: ids.booking5, status: 'booked', revenueCents: 0 });
    // Nothing was kept.
    const after = await withTenant({ clinicId: hbot, userId: null }, (db) => db.one(`SELECT 1 FROM conversations WHERE id = $1`, [ids.chat1]));
    expect(after).toBeNull();
  });
});
