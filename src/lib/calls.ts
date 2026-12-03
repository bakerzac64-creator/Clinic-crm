/**
 * Calls about an enquiry, which may be made by an AI assistant.
 *
 * Rules agreed for any call (by a person or an AI assistant):
 * - Only people who ticked the (never pre-ticked) box on the enquiry form, or told
 *   staff they're happy to be called, and who still have a mobile on file.
 * - Only about their enquiry: no selling other things on the call.
 * - Only within the hours the ACMA telemarketing standard allows, in the clinic's
 *   time zone: weekdays 9am–8pm, Saturday 9am–5pm, never Sunday or a national
 *   public holiday.
 * - An AI caller says it's an AI assistant calling for the clinic at the start,
 *   and offers to have a person call back instead.
 * - "Please don't call me" is honoured at once: staff record it on the client,
 *   and that stops all calls.
 *
 * The calling itself (e.g. Retell AI) is a later add-on; this is the consent side.
 */
import type { Db } from './db';

export const CALL_CONSENT_WORDING = (clinic: string) =>
  `I’m happy for ${clinic} to call me about this enquiry. The call may be from an AI assistant, and I can ask for a person or say no to calls at any time.`;

export type CallStatus = 'can_call' | 'opted_out' | 'no_mobile' | 'not_asked';

export const CALL_STATUS_LABELS: Record<CallStatus, string> = {
  can_call: 'Can call',
  opted_out: 'Don’t call',
  no_mobile: 'No mobile',
  not_asked: 'Not asked',
};

/** Latest consent row (or none) plus whether we have a mobile → can we call them? */
export function callStatus(latest: { status: string } | null | undefined, hasMobile: boolean): CallStatus {
  if (latest?.status === 'withdrawn') return 'opted_out';
  if (latest?.status !== 'granted') return 'not_asked';
  return hasMobile ? 'can_call' : 'no_mobile';
}

/**
 * SQL for a client's call status, for use in a SELECT where `c` is the clients row.
 * Mirrors callStatus().
 */
export const CALL_STATUS_SQL = `(
  SELECT CASE
    WHEN k.status = 'withdrawn' THEN 'opted_out'
    WHEN k.status IS DISTINCT FROM 'granted' THEN 'not_asked'
    WHEN c.phone_e164 IS NULL THEN 'no_mobile'
    ELSE 'can_call' END
  FROM (SELECT (SELECT status FROM consents x WHERE x.client_id = c.id AND x.channel = 'phone' AND x.purpose = 'enquiry_call'
                ORDER BY x.captured_at DESC, x.created_at DESC LIMIT 1) AS status) k
)`;

// ── Calling hours (ACMA Telemarketing and Research Calls Industry Standard 2017) ──

/** National public holidays (month-day), plus Easter Friday/Monday computed per year. */
const FIXED_HOLIDAYS = ['01-01', '01-26', '04-25', '12-25', '12-26'];

function easterSunday(year: number): { m: number; d: number } {
  // Anonymous Gregorian algorithm.
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  return { m: month, d: ((h + l - 7 * m + 114) % 31) + 1 };
}

function isNationalHoliday(y: number, m: number, d: number): boolean {
  const md = `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (FIXED_HOLIDAYS.includes(md)) return true;
  const e = Date.UTC(y, easterSunday(y).m - 1, easterSunday(y).d);
  const t = Date.UTC(y, m - 1, d);
  return t === e - 2 * 86400e3 || t === e + 86400e3; // Good Friday, Easter Monday
}

/** Local date/time parts in a time zone. */
function localParts(at: Date, timeZone: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-AU', {
      timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short', hourCycle: 'h23',
    }).formatToParts(at).map((x) => [x.type, x.value]),
  );
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), hour: Number(p.hour), minute: Number(p.minute), weekday: p.weekday as string };
}

/** Is `at` inside allowed calling hours in the clinic's time zone? */
export function withinCallingHours(at: Date, timeZone: string): boolean {
  const { y, m, d, hour, minute, weekday } = localParts(at, timeZone);
  if (weekday === 'Sun' || isNationalHoliday(y, m, d)) return false;
  const mins = hour * 60 + minute;
  const close = weekday === 'Sat' ? 17 * 60 : 20 * 60;
  return mins >= 9 * 60 && mins < close;
}

// ── Recording changes ──

/** Record a change to a client's call consent (an opt-out, or a verbal OK). */
export async function recordCallConsent(
  db: Db, a: { clinicId: string; clientId: string; granted: boolean; wording: string; via: 'form' | 'verbal' | 'staff' },
): Promise<void> {
  await db.query(
    // clock_timestamp(), not now(): two changes in one transaction must still sort in order.
    `INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at, withdrawn_at)
     VALUES ($1, $2, 'phone', 'enquiry_call', $3, $4, $5, clock_timestamp(), CASE WHEN $3 = 'withdrawn' THEN clock_timestamp() END)`,
    [a.clinicId, a.clientId, a.granted ? 'granted' : 'withdrawn', a.wording, a.via],
  );
}
