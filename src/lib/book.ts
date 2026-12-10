/**
 * The quick "Book" screen: find the caller, pick a free chamber, then make the
 * booking in the clinic's booking system (Fresha for the pilot), which stays
 * the record of truth. This file holds the link format and the free-slot load.
 */
import { dayOf, type Day } from './calendar';
import { loadAppointments, loadChambers } from './calendar-data';
import { freeFrom, isSpace, planDay, type Chamber, type ChamberDay } from './chambers';
import { minuteOfDay } from './calendar';
import type { Appt } from './calendar-data';
import type { Db } from './db';

export const BOOK_DAYS = 7;

/** A chosen gap: chamber, day and the gap's minutes, e.g. "<uuid>_2026-12-11_540_660". */
export type Slot = { chamberId: string; day: string; start: number; end: number };

export function slotKey(s: Slot): string {
  return `${s.chamberId}_${s.day}_${s.start}_${s.end}`;
}

export function parseSlot(v: string | undefined | null): Slot | null {
  const m = v?.match(/^([0-9a-f-]{36})_(\d{4}-\d{2}-\d{2})_(\d{1,4})_(\d{1,4})$/i);
  if (!m) return null;
  const [start, end] = [+m[3], +m[4]];
  if (start < 0 || end > 24 * 60 || end <= start) return null;
  return { chamberId: m[1].toLowerCase(), day: m[2], start, end };
}

export function bookHref(p: { q?: string; client?: string; slot?: string; from?: string; noted?: boolean }): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v) qs.set(k, v === true ? '1' : String(v));
  const s = qs.toString();
  return `/book${s ? `?${s}` : ''}`;
}

export type FreeWeek = {
  days: { day: Day; rows: ChamberDay<Appt>[]; past: boolean }[];
  chambers: Chamber[]; minLen: number; prev: string | null; next: string; today: string;
};

/** Free chamber gaps for `BOOK_DAYS` days from `from` (today if missing or in the past). */
export async function loadFreeWeek(db: Db, tz: string, from?: string | null, now = new Date()): Promise<FreeWeek> {
  const today = dayOf(tz, null, now).today;
  let cur = dayOf(tz, from && from > today ? from : today, now);
  const days: Day[] = [];
  for (let i = 0; i < BOOK_DAYS; i++) { days.push(cur.day); cur = dayOf(tz, cur.next, now); }
  const { chambers, minLen } = await loadChambers(db);
  const spaces = chambers.filter(isSpace);
  const appts = await loadAppointments(db, days[0].start, days[days.length - 1].end, false);
  const nowMin = minuteOfDay(now, tz);
  const prevKey = dayOf(tz, days[0].key, now);
  let back = prevKey;
  for (let i = 0; i < BOOK_DAYS; i++) back = dayOf(tz, back.prev, now);
  return {
    days: days.map((day) => {
      const fromMin = freeFrom(day.key, today, nowMin);
      const mine = appts.filter((a) => new Date(a.starts_at) >= day.start && new Date(a.starts_at) < day.end);
      return { day, rows: planDay(day, spaces, mine, tz, fromMin, minLen).rows, past: fromMin >= 24 * 60 };
    }),
    chambers, minLen,
    prev: days[0].key > today ? (back.day.key < today ? today : back.day.key) : null,
    next: cur.day.key, today,
  };
}
