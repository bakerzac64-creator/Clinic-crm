/**
 * Chambers (rooms, practitioners: anything bookable) on the calendar: each gets
 * its own colour, and for chambers and rooms we work out the free gaps between
 * bookings inside the location's opening hours, so staff ringing clients to
 * fill the diary can see which chamber is free when. Pure functions; the query
 * that loads them is in calendar-data.ts.
 */
import { minuteOfDay, type Day } from './calendar';

export type OpenHours = Record<string, [string, string][]>;
export type ResourceKind = 'chamber' | 'room' | 'practitioner';
export type Chamber = { id: string; name: string; kind: ResourceKind; colour: number; open: OpenHours };
/** Minutes after local midnight. */
export type Span = { start: number; end: number };

/** How many distinct colours there are (globals.css .ch-c0 … .ch-c7); after that they repeat. */
export const CHAMBER_COLOURS = 8;
export const colourClass = (c: Pick<Chamber, 'colour'> | undefined) => (c ? `ch-c${c.colour % CHAMBER_COLOURS}` : 'ch-none');

/** Chambers and rooms can sit empty; a practitioner's free time isn't something we know. */
export const isSpace = (c: Pick<Chamber, 'kind'>) => c.kind !== 'practitioner';

/** Spaces first, then practitioners, each in natural name order ("Chamber 2" before "Chamber 10"); colours follow that order. */
export function orderChambers(rows: Omit<Chamber, 'colour'>[]): Chamber[] {
  return [...rows]
    .sort((a, b) => Number(!isSpace(a)) - Number(!isSpace(b)) || a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' }))
    .map((r, i) => ({ ...r, colour: i }));
}

const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const toMin = (s: string) => {
  const [h, m] = s.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

/** The opening hours for one calendar day, as minute spans. */
export function openRanges(open: OpenHours | null | undefined, day: Pick<Day, 'y' | 'm' | 'd'>): Span[] {
  const dow = DOW[new Date(Date.UTC(day.y, day.m - 1, day.d)).getUTCDay()];
  return (open?.[dow] ?? [])
    .map(([a, b]) => ({ start: toMin(a), end: toMin(b) }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start);
}

/** Gaps of at least `minLen` minutes inside `open` that no `busy` span touches, from `fromMin` on. */
export function freeGaps(open: Span[], busy: Span[], minLen: number, fromMin = 0): Span[] {
  const out: Span[] = [];
  const sorted = [...busy].sort((a, b) => a.start - b.start);
  const push = (start: number, end: number) => { if (end - start >= minLen) out.push({ start, end }); };
  for (const r of open) {
    let cur = Math.max(r.start, fromMin);
    for (const b of sorted) {
      if (cur >= r.end || b.start >= r.end) break;
      if (b.end <= cur) continue;
      if (b.start > cur) push(cur, b.start);
      cur = Math.max(cur, b.end);
    }
    if (cur < r.end) push(cur, r.end);
  }
  return out;
}

/** Closed time between `from` and `to` (minutes): everything outside the open spans. */
export function closedRanges(open: Span[], from: number, to: number): Span[] {
  const out: Span[] = [];
  let cur = from;
  for (const r of open) {
    if (r.start > cur) out.push({ start: cur, end: Math.min(r.start, to) });
    cur = Math.max(cur, r.end);
  }
  if (cur < to) out.push({ start: cur, end: to });
  return out.filter((r) => r.end > r.start);
}

/** Where free slots may start on a day: nowhere on past days, from the next quarter hour today, anywhere later. */
export function freeFrom(dayKey: string, todayKey: string, nowMin: number): number {
  if (dayKey < todayKey) return 24 * 60;
  if (dayKey > todayKey) return 0;
  return Math.ceil(nowMin / 15) * 15;
}

type Timed = { resource_id: string | null; starts_at: Date; ends_at: Date };

export type ChamberDay<A> = { chamber: Chamber; appts: A[]; open: Span[]; free: Span[] };

/**
 * One day, split by chamber: each chamber's appointments, opening hours and
 * free gaps. Appointments with no chamber, or one we don't know, come back in
 * `other`. Practitioners get no free gaps.
 */
export function planDay<A extends Timed>(
  day: Day, chambers: Chamber[], appts: A[], tz: string, fromMin: number, minLen: number,
): { rows: ChamberDay<A>[]; other: A[] } {
  const span = (a: A): Span => {
    const start = minuteOfDay(new Date(a.starts_at), tz);
    const len = Math.max(0, (new Date(a.ends_at).getTime() - new Date(a.starts_at).getTime()) / 60000);
    return { start, end: Math.min(24 * 60, start + len) };
  };
  const known = new Set(chambers.map((c) => c.id));
  const rows = chambers.map((chamber) => {
    const mine = appts.filter((a) => a.resource_id === chamber.id);
    const open = openRanges(chamber.open, day);
    return { chamber, appts: mine, open, free: isSpace(chamber) ? freeGaps(open, mine.map(span), minLen, fromMin) : [] };
  });
  return { rows, other: appts.filter((a) => !a.resource_id || !known.has(a.resource_id)) };
}

/** "9:30am" from minutes after midnight. */
export function clock(min: number): string {
  const h = Math.floor(min / 60) % 24;
  const m = min % 60;
  return `${h % 12 === 0 ? 12 : h % 12}${m ? `:${String(m).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`;
}

/** "1h 30m", "45m", "2h". */
export function duration(min: number): string {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h}h${m ? ` ${m}m` : ''}` : `${m}m`;
}

export const freeMinutes = (spans: Span[]) => spans.reduce((a, s) => a + s.end - s.start, 0);
