/**
 * Stores payments (from any route), matches them to appointments, and keeps
 * the "match card payments" to-do up to date. Every function takes a
 * tenant-scoped Db, so RLS keeps each clinic to its own payments.
 */
import type { Db } from '../db';
import { findClient } from '../fresha/import';
import { weekWindow } from '../dashboard';
import { utcToZonedParts, zonedTimeToUtc } from '../fresha/parse-utils';
import { autoPick, rankCandidates, type Candidate, type Ranked } from './match';
import type { PaymentEvent, PaymentProvider } from './providers';

/** Who paid, when the provider knows (e.g. a Square customer). Used only to find the client. */
export interface ClientHint {
  name: string | null;
  email: string | null;
  phoneE164: string | null;
}

export interface RecordStats {
  rows: number;
  created: number;
  duplicates: number;
  matched: number;
  unmatched: number;
  refunds: number;
}

/** Appointments and pack sales around a payment's time, with whether each is already paid. */
export async function loadCandidates(db: Db, paidAt: Date, excludePaymentId?: string): Promise<Candidate[]> {
  const from = new Date(paidAt.getTime() - 14 * 3600_000);
  const to = new Date(paidAt.getTime() + 6 * 3600_000);
  const bookings = await db.query<{ id: string; client_id: string; name: string; starts_at: Date; ends_at: Date; price_cents: number | null; pack: boolean; service: string | null; paid: boolean }>(
    `SELECT b.id, b.client_id, trim(c.first_name || ' ' || coalesce(c.last_name, '')) AS name, b.starts_at, b.ends_at, b.price_cents,
            b.pack_purchase_id IS NOT NULL AS pack, s.name AS service,
            EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = b.id AND p.kind = 'payment' AND p.id IS DISTINCT FROM $3) AS paid
     FROM bookings b JOIN clients c ON c.id = b.client_id LEFT JOIN services s ON s.id = b.service_id
     WHERE b.starts_at >= $1 AND b.starts_at < $2 AND b.status <> 'cancelled' AND c.deleted_at IS NULL
     ORDER BY b.starts_at LIMIT 60`,
    [from, to, excludePaymentId ?? null],
  );
  const packs = await db.query<{ id: string; client_id: string; name: string; purchased_at: Date; price_cents: number; product: string; paid: boolean }>(
    `SELECT pp.id, pp.client_id, trim(c.first_name || ' ' || coalesce(c.last_name, '')) AS name, pp.purchased_at, pp.price_cents,
            pr.name AS product,
            EXISTS (SELECT 1 FROM payments p WHERE p.pack_purchase_id = pp.id AND p.kind = 'payment' AND p.id IS DISTINCT FROM $3) AS paid
     FROM pack_purchases pp JOIN clients c ON c.id = pp.client_id JOIN pack_products pr ON pr.id = pp.pack_product_id
     WHERE pp.purchased_at >= $1 AND pp.purchased_at < $2 AND c.deleted_at IS NULL LIMIT 20`,
    [from, to, excludePaymentId ?? null],
  );
  return [
    ...bookings.map((b): Candidate => ({
      kind: 'booking', id: b.id, clientId: b.client_id, clientName: b.name, at: b.starts_at, endsAt: b.ends_at,
      priceCents: b.pack ? null : b.price_cents, paid: b.paid, label: b.pack ? `${b.service ?? 'Session'} (on a pack)` : (b.service ?? 'Session'),
    })),
    ...packs.map((p): Candidate => ({
      kind: 'pack', id: p.id, clientId: p.client_id, clientName: p.name, at: p.purchased_at, endsAt: p.purchased_at,
      priceCents: p.price_cents, paid: p.paid, label: `${p.product} (pack sale)`,
    })),
  ];
}

async function setMatch(db: Db, paymentId: string, c: { clientId: string; bookingId?: string | null; packId?: string | null }, how: 'auto' | 'manual', userId: string | null) {
  await db.query(
    `UPDATE payments SET client_id = $2, booking_id = $3, pack_purchase_id = $4, matched = $5, matched_by = $6 WHERE id = $1`,
    [paymentId, c.clientId, c.bookingId ?? null, c.packId ?? null, how, userId],
  );
}

/** A refund goes to whoever paid that amount on that card in the last 90 days, if exactly one did. */
async function matchRefund(db: Db, id: string, e: PaymentEvent): Promise<boolean> {
  if (!e.cardLast4) return false;
  const r = await db.query<{ client_id: string }>(
    `SELECT DISTINCT client_id FROM payments
     WHERE kind = 'payment' AND client_id IS NOT NULL AND card_last4 = $1 AND amount_cents = $2
       AND paid_at BETWEEN $3::timestamptz - interval '90 days' AND $3`,
    [e.cardLast4, -e.amountCents, e.paidAt],
  );
  if (r.length !== 1) return false;
  await setMatch(db, id, { clientId: r[0].client_id }, 'auto', null);
  return true;
}

/**
 * Stores payments from one source. Re-sending the same payment (an overlapping
 * export, a repeated webhook) changes nothing. New payments are matched where
 * it is safe; the rest wait on the Payments page.
 */
export async function recordPayments(
  db: Db, clinicId: string, events: (PaymentEvent & { clientName?: string | null; clientHint?: ClientHint | null })[],
  opts: { provider: PaymentProvider; via: 'csv' | 'live' | 'file'; importJobId?: string | null },
): Promise<RecordStats> {
  const stats: RecordStats = { rows: events.length, created: 0, duplicates: 0, matched: 0, unmatched: 0, refunds: 0 };
  for (const e of events) {
    const ins = await db.one<{ id: string }>(
      `INSERT INTO payments (clinic_id, provider, via, external_id, paid_at, amount_cents, kind, card_type, card_last4, terminal, import_job_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (clinic_id, provider, external_id) DO NOTHING RETURNING id`,
      [clinicId, opts.provider, opts.via, e.externalId, e.paidAt, e.amountCents, e.kind, e.cardType, e.cardLast4, e.terminal, opts.importJobId ?? null],
    );
    if (!ins) { stats.duplicates++; continue; }
    stats.created++;
    if (e.kind === 'refund') stats.refunds++;
    let ok = false;
    if (e.kind === 'refund') ok = await matchRefund(db, ins.id, e);
    else {
      const cands = await loadCandidates(db, e.paidAt, ins.id);
      const hinted = e.clientHint ? await findClient(db, { email: e.clientHint.email, phoneE164: e.clientHint.phoneE164, fullName: e.clientHint.name }) : null;
      // Who paid is known (a Square customer, say): their own appointment that day, at any price, or just them.
      const own = hinted ? cands.filter((c) => c.clientId === hinted && !c.paid) : [];
      const pick = hinted
        ? (own.find((c) => c.priceCents === e.amountCents) ?? (own.length === 1 ? own[0] : null))
        : autoPick({ paidAt: e.paidAt, amountCents: e.amountCents, clientName: e.clientName ?? e.clientHint?.name }, cands);
      if (pick) {
        await setMatch(db, ins.id, { clientId: pick.clientId, bookingId: pick.kind === 'booking' ? pick.id : null, packId: pick.kind === 'pack' ? pick.id : null }, 'auto', null);
        ok = true;
      } else if (hinted) {
        await setMatch(db, ins.id, { clientId: hinted }, 'auto', null);
        ok = true;
      }
    }
    if (ok) stats.matched++;
    else stats.unmatched++;
  }
  await refreshMatchTask(db, clinicId);
  return stats;
}

export type MatchChoice =
  | { kind: 'booking'; id: string }
  | { kind: 'pack'; id: string }
  | { kind: 'client'; id: string }
  | { kind: 'ignore' }
  | { kind: 'clear' };

/** A person matches (or un-matches, or sets aside) one payment. Returns false if a target doesn't exist. */
export async function matchPayment(db: Db, clinicId: string, paymentId: string, choice: MatchChoice, userId: string): Promise<boolean> {
  const p = await db.one<{ id: string }>('SELECT id FROM payments WHERE id = $1', [paymentId]);
  if (!p) return false;
  if (choice.kind === 'ignore' || choice.kind === 'clear') {
    await db.query(
      `UPDATE payments SET client_id = NULL, booking_id = NULL, pack_purchase_id = NULL, matched = $2, matched_by = $3 WHERE id = $1`,
      [paymentId, choice.kind === 'ignore' ? 'ignored' : null, choice.kind === 'ignore' ? userId : null],
    );
  } else if (choice.kind === 'booking') {
    const b = await db.one<{ client_id: string }>('SELECT client_id FROM bookings WHERE id = $1', [choice.id]);
    if (!b) return false;
    await setMatch(db, paymentId, { clientId: b.client_id, bookingId: choice.id }, 'manual', userId);
  } else if (choice.kind === 'pack') {
    const pk = await db.one<{ client_id: string }>('SELECT client_id FROM pack_purchases WHERE id = $1', [choice.id]);
    if (!pk) return false;
    await setMatch(db, paymentId, { clientId: pk.client_id, packId: choice.id }, 'manual', userId);
  } else {
    const c = await db.one('SELECT 1 FROM clients WHERE id = $1 AND deleted_at IS NULL', [choice.id]);
    if (!c) return false;
    await setMatch(db, paymentId, { clientId: choice.id }, 'manual', userId);
  }
  await refreshMatchTask(db, clinicId);
  return true;
}

export const MATCH_TASK_PREFIX = 'Match card payment';

/** One open to-do while payments are waiting: "Match 3 card payments". Ticked off when none are left. */
export async function refreshMatchTask(db: Db, clinicId: string): Promise<void> {
  const n = (await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM payments WHERE matched IS NULL`))!.n;
  const open = await db.one<{ id: string }>(
    `SELECT id FROM tasks WHERE done_at IS NULL AND kind = 'general' AND origin = 'automation' AND title LIKE 'Match % card payment%'
     ORDER BY created_at LIMIT 1`,
  );
  const title = `Match ${n} card payment${n === 1 ? '' : 's'} to clients (Payments page)`;
  if (n === 0) {
    if (open) await db.query('UPDATE tasks SET done_at = now() WHERE id = $1', [open.id]);
  } else if (open) {
    await db.query('UPDATE tasks SET title = $2 WHERE id = $1', [open.id, title]);
  } else {
    await db.query(`INSERT INTO tasks (clinic_id, title, origin, kind, due_at) VALUES ($1, $2, 'automation', 'general', now())`, [clinicId, title]);
  }
}

export interface UnmatchedPayment {
  id: string;
  provider: PaymentProvider;
  paid_at: Date;
  amount_cents: number;
  kind: 'payment' | 'refund';
  card_type: string | null;
  card_last4: string | null;
  suggestions: Ranked[];
}

export async function loadUnmatched(db: Db, limit = 50): Promise<UnmatchedPayment[]> {
  const rows = await db.query<Omit<UnmatchedPayment, 'suggestions'>>(
    `SELECT id, provider, paid_at, amount_cents, kind, card_type, card_last4 FROM payments
     WHERE matched IS NULL ORDER BY paid_at DESC LIMIT $1`,
    [limit],
  );
  const out: UnmatchedPayment[] = [];
  for (const r of rows) {
    const cands = r.kind === 'payment' ? await loadCandidates(db, r.paid_at, r.id) : [];
    out.push({ ...r, suggestions: rankCandidates({ paidAt: r.paid_at, amountCents: r.amount_cents }, cands).slice(0, 8) });
  }
  return out;
}

export interface Takings {
  todayCents: number;
  weekCents: number;
  lastWeekCents: number;
  monthCents: number;
  weekCount: number;
  unmatched: number;
  lastPaymentAt: Date | null;
}

/** Card takings (payments less refunds) in the clinic's own days and weeks. */
export async function loadTakings(db: Db, tz: string, now = new Date()): Promise<Takings> {
  const p = utcToZonedParts(now, tz);
  const today = zonedTimeToUtc(p.y, p.m, p.d, 0, 0, tz);
  const month = zonedTimeToUtc(p.y, p.m, 1, 0, 0, tz);
  const w = weekWindow(tz, 0, now);
  const lw = weekWindow(tz, 1, now);
  const r = await db.one<{ today: number; week: number; last_week: number; month: number; week_count: number; unmatched: number; last_at: Date | null }>(
    `SELECT coalesce(sum(amount_cents) FILTER (WHERE paid_at >= $1 AND matched IS DISTINCT FROM 'ignored'), 0)::int AS today,
            coalesce(sum(amount_cents) FILTER (WHERE paid_at >= $2 AND paid_at < $3 AND matched IS DISTINCT FROM 'ignored'), 0)::int AS week,
            coalesce(sum(amount_cents) FILTER (WHERE paid_at >= $4 AND paid_at < $2 AND matched IS DISTINCT FROM 'ignored'), 0)::int AS last_week,
            coalesce(sum(amount_cents) FILTER (WHERE paid_at >= $5 AND matched IS DISTINCT FROM 'ignored'), 0)::int AS month,
            count(*) FILTER (WHERE paid_at >= $2 AND paid_at < $3 AND kind = 'payment')::int AS week_count,
            count(*) FILTER (WHERE matched IS NULL)::int AS unmatched,
            max(paid_at) AS last_at
     FROM payments`,
    [today, w.start, w.end, lw.start, month],
  );
  return {
    todayCents: r!.today, weekCents: r!.week, lastWeekCents: r!.last_week, monthCents: r!.month,
    weekCount: r!.week_count, unmatched: r!.unmatched, lastPaymentAt: r!.last_at,
  };
}
