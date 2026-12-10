/**
 * "Bookings won": proof that the AI text-back brings in new clients.
 *
 * A text-back chat (the instant reply to a website enquiry, or the missed-call text) wins a
 * booking when the person had never booked before the chat, and their first booking was made
 * within 14 days of it. The person is matched by their client record, or any other record with
 * the same email or mobile (unless the emails differ), because Fresha imports can bring the same
 * person in separately.
 *
 * "When it was booked" is the booking's created_at: the time the online-booking email arrived,
 * or Fresha's "created date" from the appointments CSV (the import keeps the earlier of the two).
 *
 * Revenue won is what the person has spent since the chat: card payments matched to them, or the
 * price of their completed sessions and packs where that's higher (cash, or payments not imported).
 */
import type { Db } from './db';

export const WON_WITHIN_DAYS = 14;

export type ChatTrigger = 'enquiry' | 'missed_call';

export const TRIGGER_LABELS: Record<ChatTrigger, string> = {
  enquiry: 'Website enquiry',
  missed_call: 'Missed call',
};

export const TRIGGER_PLURALS: Record<ChatTrigger, string> = {
  enquiry: 'Website enquiries',
  missed_call: 'Missed calls',
};

export interface Win {
  chatId: string;
  trigger: ChatTrigger;
  chatAt: Date;
  clientId: string;
  firstName: string;
  lastName: string | null;
  bookingId: string;
  bookedAt: Date;
  startsAt: Date;
  status: 'booked' | 'completed';
  service: string | null;
  /** Completed sessions since the chat. */
  visits: number;
  boughtPack: boolean;
  /** Card payments matched to them since the chat. */
  paidCents: number;
  /** Completed sessions (not on a pack) plus packs bought, at their prices, since the chat. */
  valueCents: number;
  revenueCents: number;
}

export interface Chat {
  id: string;
  trigger: ChatTrigger;
  chatAt: Date;
  won: boolean;
}

export interface WonSummary {
  chats: number;
  won: number;
  rate: number | null;
  revenueCents: number;
  /** Chats still inside their 14 days with no booking yet. */
  deciding: number;
  byTrigger: Record<ChatTrigger, { chats: number; won: number }>;
  /** Median hours from the first text to the booking. */
  medianHoursToBook: number | null;
}

/** Days back for a period choice; null = since the start. */
export function parsePeriod(v: string | undefined): number | null {
  if (v === 'all') return null;
  const n = Number(v);
  return [7, 30, 90, 365].includes(n) ? n : 30;
}

export function summarise(chats: Chat[], wins: Win[], now = new Date()): WonSummary {
  const byTrigger: WonSummary['byTrigger'] = { enquiry: { chats: 0, won: 0 }, missed_call: { chats: 0, won: 0 } };
  let deciding = 0;
  for (const c of chats) {
    byTrigger[c.trigger].chats++;
    if (c.won) byTrigger[c.trigger].won++;
    else if (now.getTime() - c.chatAt.getTime() < WON_WITHIN_DAYS * 86_400_000) deciding++;
  }
  const won = chats.filter((c) => c.won).length;
  const ids = new Set(chats.map((c) => c.id));
  const counted = wins.filter((w) => ids.has(w.chatId));
  const hours = counted.map((w) => (w.bookedAt.getTime() - w.chatAt.getTime()) / 3_600_000).sort((a, b) => a - b);
  const mid = Math.floor(hours.length / 2);
  return {
    chats: chats.length,
    won,
    rate: chats.length ? won / chats.length : null,
    revenueCents: counted.reduce((a, w) => a + w.revenueCents, 0),
    deciding,
    byTrigger,
    medianHoursToBook: hours.length === 0 ? null : hours.length % 2 ? hours[mid] : (hours[mid - 1] + hours[mid]) / 2,
  };
}

/**
 * Text-back chats with new people since `since` (null = all), and the bookings they won.
 * Runs inside the clinic's tenant transaction, so RLS keeps it to one clinic.
 */
export async function loadBookingsWon(db: Db, since: Date | null): Promise<{ chats: Chat[]; wins: Win[] }> {
  const rows = await db.query<{
    chat_id: string; trigger: ChatTrigger; chat_at: Date; booking_id: string | null; client_id: string | null;
    first_name: string | null; last_name: string | null; booked_at: Date | null; starts_at: Date | null; status: 'booked' | 'completed' | null;
    service: string | null; visits: number | null; bought_pack: boolean | null; paid_cents: number | null; value_cents: number | null;
  }>(
    `WITH chats AS (
       SELECT cv.id, cv.client_id, cv.trigger, cv.created_at AS chat_at, c.phone_e164, lower(nullif(c.email, '')) AS email
       FROM conversations cv JOIN clients c ON c.id = cv.client_id
       WHERE cv.trigger IN ('enquiry', 'missed_call') AND ($1::timestamptz IS NULL OR cv.created_at >= $1)
     ),
     -- Every client record that is the same person: the chat's own, one with the same email, or one
     -- with the same mobile unless the two emails differ (a family sharing a phone is not one person).
     same AS (
       SELECT ch.id AS chat_id, p.id AS client_id
       FROM chats ch JOIN clients p ON p.deleted_at IS NULL
         AND (p.id = ch.client_id
              OR lower(p.email) = ch.email
              OR (p.phone_e164 = ch.phone_e164 AND (ch.email IS NULL OR nullif(p.email, '') IS NULL OR lower(p.email) = ch.email)))
     ),
     -- Only people who had never booked before the chat count.
     fresh AS (
       SELECT ch.* FROM chats ch
       WHERE NOT EXISTS (
         SELECT 1 FROM same s JOIN bookings b ON b.client_id = s.client_id
         WHERE s.chat_id = ch.id AND b.status <> 'cancelled' AND (b.created_at < ch.chat_at OR b.starts_at < ch.chat_at))
     ),
     firsts AS (
       SELECT DISTINCT ON (f.id) f.id AS chat_id, f.chat_at, b.id AS booking_id, b.client_id, b.created_at AS booked_at,
              b.starts_at, b.status, b.service_id
       FROM fresh f JOIN same s ON s.chat_id = f.id JOIN bookings b ON b.client_id = s.client_id
       WHERE b.status IN ('booked', 'completed')
         AND b.created_at >= f.chat_at AND b.created_at < f.chat_at + make_interval(days => $2)
       ORDER BY f.id, b.created_at, b.starts_at
     ),
     -- One booking is won once, by the earliest chat.
     wins AS (
       SELECT DISTINCT ON (booking_id) * FROM firsts ORDER BY booking_id, chat_at
     )
     SELECT f.id AS chat_id, f.trigger, f.chat_at, w.booking_id, w.client_id, c.first_name, c.last_name, w.booked_at,
            w.starts_at, w.status, sv.name AS service,
            (SELECT count(*)::int FROM bookings b WHERE b.client_id IN (SELECT client_id FROM same WHERE chat_id = f.id)
               AND b.status = 'completed' AND b.starts_at >= f.chat_at) AS visits,
            EXISTS (SELECT 1 FROM pack_purchases p WHERE p.client_id IN (SELECT client_id FROM same WHERE chat_id = f.id)
               AND p.purchased_at >= f.chat_at) AS bought_pack,
            (SELECT coalesce(sum(p.amount_cents), 0)::int FROM payments p
               WHERE p.client_id IN (SELECT client_id FROM same WHERE chat_id = f.id) AND p.paid_at >= f.chat_at) AS paid_cents,
            ((SELECT coalesce(sum(b.price_cents), 0) FROM bookings b
               WHERE b.client_id IN (SELECT client_id FROM same WHERE chat_id = f.id) AND b.status = 'completed'
                 AND b.pack_purchase_id IS NULL AND b.starts_at >= f.chat_at)
             + (SELECT coalesce(sum(p.price_cents), 0) FROM pack_purchases p
               WHERE p.client_id IN (SELECT client_id FROM same WHERE chat_id = f.id) AND p.purchased_at >= f.chat_at))::int AS value_cents
     FROM fresh f
     LEFT JOIN wins w ON w.chat_id = f.id
     LEFT JOIN clients c ON c.id = w.client_id
     LEFT JOIN services sv ON sv.id = w.service_id
     ORDER BY f.chat_at DESC`,
    [since, WON_WITHIN_DAYS],
  );
  const chats: Chat[] = rows.map((r) => ({ id: r.chat_id, trigger: r.trigger, chatAt: new Date(r.chat_at), won: r.booking_id !== null }));
  const wins: Win[] = rows.filter((r) => r.booking_id).map((r) => {
    const paid = r.paid_cents ?? 0;
    const value = r.value_cents ?? 0;
    return {
      chatId: r.chat_id, trigger: r.trigger, chatAt: new Date(r.chat_at), clientId: r.client_id!, firstName: r.first_name!,
      lastName: r.last_name, bookingId: r.booking_id!, bookedAt: new Date(r.booked_at!), startsAt: new Date(r.starts_at!),
      status: r.status!, service: r.service, visits: r.visits ?? 0, boughtPack: !!r.bought_pack,
      paidCents: paid, valueCents: value, revenueCents: Math.max(paid, value),
    };
  });
  return { chats, wins };
}

/** "3 h", "2 days": how long the person took to book after the first text. */
export function timeToBook(chatAt: Date, bookedAt: Date): string {
  const h = (bookedAt.getTime() - chatAt.getTime()) / 3_600_000;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 36) return `${Math.round(h)} h`;
  return `${Math.round(h / 24)} days`;
}
