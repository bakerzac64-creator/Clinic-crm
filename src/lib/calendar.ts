/**
 * Week maths for the calendar, in the clinic's own timezone (Monday to Sunday).
 */
import { utcToZonedParts, zonedTimeToUtc } from './fresha/parse-utils';

export type Day = { key: string; start: Date; end: Date; y: number; m: number; d: number };
export type Week = { key: string; start: Date; end: Date; days: Day[]; prev: string; next: string; thisWeek: string };

const pad = (n: number) => String(n).padStart(2, '0');
const keyOf = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

/** Adds days to a calendar date (no timezone involved). */
function addDays(y: number, m: number, d: number, n: number) {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function mondayOf(y: number, m: number, d: number) {
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
  return addDays(y, m, d, dow === 0 ? -6 : 1 - dow);
}

/** The week containing `weekKey` (YYYY-MM-DD), or the current week in `tz`. */
export function weekOf(tz: string, weekKey?: string | null, now = new Date()): Week {
  let base = utcToZonedParts(now, tz);
  const today = mondayOf(base.y, base.m, base.d);
  const match = weekKey?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) base = { ...base, y: +match[1], m: +match[2], d: +match[3] };
  const mon = mondayOf(base.y, base.m, base.d);
  const days: Day[] = [];
  for (let i = 0; i < 7; i++) {
    const a = addDays(mon.y, mon.m, mon.d, i);
    const b = addDays(mon.y, mon.m, mon.d, i + 1);
    days.push({ key: keyOf(a.y, a.m, a.d), y: a.y, m: a.m, d: a.d, start: zonedTimeToUtc(a.y, a.m, a.d, 0, 0, tz), end: zonedTimeToUtc(b.y, b.m, b.d, 0, 0, tz) });
  }
  const p = addDays(mon.y, mon.m, mon.d, -7);
  const n = addDays(mon.y, mon.m, mon.d, 7);
  return {
    key: days[0].key, start: days[0].start, end: days[6].end, days,
    prev: keyOf(p.y, p.m, p.d), next: keyOf(n.y, n.m, n.d), thisWeek: keyOf(today.y, today.m, today.d),
  };
}

/** Which day of the week an instant falls on, in `tz`. */
export function dayKeyOf(at: Date, tz: string): string {
  const z = utcToZonedParts(at, tz);
  return keyOf(z.y, z.m, z.d);
}
