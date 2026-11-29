/** Tolerant parsers for the date, time, money and duration formats Fresha exports and emails use. */

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

/** Offset (minutes) of `tz` from UTC at the given instant. */
function tzOffsetMinutes(at: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - at.getTime()) / 60000);
}

/** Converts a wall-clock time in `tz` (e.g. Australia/Brisbane) to a UTC Date. */
export function zonedTimeToUtc(y: number, m: number, d: number, h: number, min: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d, h, min);
  let off = tzOffsetMinutes(new Date(guess), tz);
  let utc = guess - off * 60000;
  // Second pass handles DST boundaries (Sydney/Melbourne clinics).
  const off2 = tzOffsetMinutes(new Date(utc), tz);
  if (off2 !== off) {
    off = off2;
    utc = guess - off * 60000;
  }
  return new Date(utc);
}

/** Wall-clock parts of an instant in `tz`. */
export function utcToZonedParts(at: Date, tz: string) {
  const off = tzOffsetMinutes(at, tz);
  const z = new Date(at.getTime() + off * 60000);
  return { y: z.getUTCFullYear(), m: z.getUTCMonth() + 1, d: z.getUTCDate(), h: z.getUTCHours(), min: z.getUTCMinutes(), dow: z.getUTCDay() };
}

export interface DateParts { y: number | null; m: number; d: number }
export interface TimeParts { h: number; min: number }

export function parseDatePart(s: string): DateParts | null {
  const t = s.trim().toLowerCase().replace(/(\d)t(\d)/, '$1 $2').replace(/(\d)(st|nd|rd|th)\b/g, '$1');
  let m: RegExpMatchArray | null;
  if ((m = t.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/))) return { y: +m[1], m: +m[2], d: +m[3] };
  // Australian order: day/month/year
  if ((m = t.match(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})\b/))) {
    const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    return { y, m: +m[2], d: +m[1] };
  }
  // 30 Nov 2026 / 30 November / Sat, 30 Nov
  if ((m = t.match(/\b(\d{1,2})\s+([a-z]{3,9})\.?,?(?:\s+(\d{4}))?\b/)) && MONTHS[m[2].slice(0, 3)]) {
    return { y: m[3] ? +m[3] : null, m: MONTHS[m[2].slice(0, 3)], d: +m[1] };
  }
  // Nov 30, 2026
  if ((m = t.match(/\b([a-z]{3,9})\.?\s+(\d{1,2}),?(?:\s+(\d{4}))?\b/)) && MONTHS[m[1].slice(0, 3)]) {
    return { y: m[3] ? +m[3] : null, m: MONTHS[m[1].slice(0, 3)], d: +m[2] };
  }
  return null;
}

export function parseTimePart(s: string): TimeParts | null {
  const t = s.trim().toLowerCase().replace(/(\d)t(\d)/, '$1 $2'); // ISO "2026-11-27T16:00"

  // Strip any date-ish tokens first so "2026-11-30" isn't read as a time.
  const cleaned = t.replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/, ' ').replace(/\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/, ' ');
  let h: number;
  let min: number;
  let ap: string | undefined;
  const hm = cleaned.match(/\b(\d{1,2})[:.](\d{2})\s*(am|pm|a\.m\.|p\.m\.)?/);
  const hOnly = cleaned.match(/\b(\d{1,2})\s*(am|pm|a\.m\.|p\.m\.)/);
  if (hm) {
    h = +hm[1];
    min = +hm[2];
    ap = hm[3];
  } else if (hOnly) {
    h = +hOnly[1];
    min = 0;
    ap = hOnly[2];
  } else return null;
  ap = ap?.replace(/\./g, '');
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return { h, min };
}

/** Picks the year that puts month/day closest to `ref` (for "Sat, 30 Nov at 10am" emails). */
function inferYear(m: number, d: number, ref: Date): number {
  const y = ref.getUTCFullYear();
  const candidates = [y - 1, y, y + 1];
  let best = y;
  let bestDiff = Infinity;
  for (const c of candidates) {
    const diff = Math.abs(Date.UTC(c, m - 1, d) - ref.getTime());
    if (diff < bestDiff) { best = c; bestDiff = diff; }
  }
  return best;
}

/**
 * Parses a date and optional separate time (or a combined string) as wall-clock
 * time in the clinic's timezone. Returns null if no date can be found.
 */
export function parseLocalDateTime(date: string, time: string | null | undefined, tz: string, ref = new Date()): Date | null {
  // Full ISO timestamp with an explicit offset: already an instant.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(date.trim())) {
    const d = new Date(date.trim());
    return isNaN(d.getTime()) ? null : d;
  }
  const dp = parseDatePart(date);
  if (!dp) return null;
  const tp = (time && parseTimePart(time)) || parseTimePart(date) || { h: 0, min: 0 };
  const y = dp.y ?? inferYear(dp.m, dp.d, ref);
  if (dp.m < 1 || dp.m > 12 || dp.d < 1 || dp.d > 31) return null;
  return zonedTimeToUtc(y, dp.m, dp.d, tp.h, tp.min, tz);
}

/** "50 min", "1h 30min", "1 hr", "90", "0:50" → minutes. */
export function parseDurationMinutes(s: string | null | undefined): number | null {
  if (!s) return null;
  const t = s.trim().toLowerCase();
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^(\d{1,2}):(\d{2})$/))) return +m[1] * 60 + +m[2];
  const h = t.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/);
  const mi = t.match(/(\d+)\s*(?:m|min|mins|minute|minutes)\b/);
  if (h || mi) return Math.round((h ? parseFloat(h[1]) * 60 : 0) + (mi ? +mi[1] : 0));
  if ((m = t.match(/^(\d+)$/))) return +m[1];
  return null;
}

/** "$1,050.00", "A$105", "105" → cents. */
export function parseMoneyCents(s: string | null | undefined): number | null {
  if (!s) return null;
  const neg = /^\s*-|\(.*\)/.test(s);
  const n = s.replace(/[^\d.]/g, '');
  if (!n || isNaN(parseFloat(n))) return null;
  const cents = Math.round(parseFloat(n) * 100);
  return neg ? -cents : cents;
}

export type BookingStatus = 'booked' | 'cancelled' | 'no_show' | 'completed';

export function mapFreshaStatus(s: string | null | undefined): BookingStatus {
  const t = (s ?? '').toLowerCase();
  if (/no.?show/.test(t)) return 'no_show';
  if (/cancel/.test(t)) return 'cancelled';
  if (/complete|checked.?out|paid|finished/.test(t)) return 'completed';
  return 'booked'; // new, booked, confirmed, arrived, started
}

export function splitName(full: string): { first: string; last: string | null } {
  const parts = full.trim().split(/\s+/);
  if (parts.length <= 1) return { first: parts[0] ?? '', last: null };
  return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] };
}
