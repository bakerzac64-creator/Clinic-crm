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

export type DayView = { day: Day; prev: string; next: string; today: string };

/** The day `dayKey` (YYYY-MM-DD), or today in `tz`, with the days either side. */
export function dayOf(tz: string, dayKey?: string | null, now = new Date()): DayView {
  const t = utcToZonedParts(now, tz);
  let { y, m, d } = t;
  const match = dayKey?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match && !Number.isNaN(Date.UTC(+match[1], +match[2] - 1, +match[3]))) {
    const n = addDays(+match[1], +match[2], +match[3], 0); // normalises 2026-02-30 and the like
    ({ y, m, d } = n);
  }
  const b = addDays(y, m, d, 1);
  const p = addDays(y, m, d, -1);
  return {
    day: { key: keyOf(y, m, d), y, m, d, start: zonedTimeToUtc(y, m, d, 0, 0, tz), end: zonedTimeToUtc(b.y, b.m, b.d, 0, 0, tz) },
    prev: keyOf(p.y, p.m, p.d), next: keyOf(b.y, b.m, b.d), today: keyOf(t.y, t.m, t.d),
  };
}

// ── Time grid: where each appointment sits ──

/** Minutes after local midnight, in `tz` (wall-clock time, so daylight-saving days still line up). */
export function minuteOfDay(at: Date, tz: string): number {
  const z = utcToZonedParts(at, tz);
  return z.h * 60 + z.min;
}

export type Placed<T> = { item: T; top: number; height: number; lane: number; lanes: number };

/**
 * Places one day's appointments on the grid. Overlapping ones (two chambers at
 * once) sit side by side: each gets a lane, and every appointment in an
 * overlapping group shares the group's lane count. Minutes are from local midnight.
 */
export function layoutDay<T>(items: T[], startMin: (t: T) => number, endMin: (t: T) => number): Placed<T>[] {
  const sorted = items
    .map((item) => ({ item, s: startMin(item), e: Math.max(endMin(item), startMin(item) + 15) }))
    .sort((a, b) => a.s - b.s || b.e - a.e);
  const out: Placed<T>[] = [];
  let group: (Placed<T> & { e: number })[] = [];
  let groupEnd = -1;
  const close = () => { const n = Math.max(0, ...group.map((g) => g.lane + 1)); for (const g of group) out.push({ item: g.item, top: g.top, height: g.height, lane: g.lane, lanes: n }); group = []; };
  for (const x of sorted) {
    if (x.s >= groupEnd) { close(); groupEnd = -1; }
    const busy = new Set(group.filter((g) => g.e > x.s).map((g) => g.lane));
    let lane = 0;
    while (busy.has(lane)) lane++;
    group.push({ item: x.item, top: x.s, height: x.e - x.s, lane, lanes: 0, e: x.e });
    groupEnd = Math.max(groupEnd, x.e);
  }
  close();
  return out;
}

/** Hours the grid shows: 7 am to 7 pm, stretched to fit anything earlier or later. */
export function gridHours(mins: { start: number; end: number }[], from = 7, to = 19): { from: number; to: number } {
  for (const m of mins) {
    from = Math.min(from, Math.floor(m.start / 60));
    to = Math.max(to, Math.min(24, Math.ceil(m.end / 60)));
  }
  return { from, to };
}
