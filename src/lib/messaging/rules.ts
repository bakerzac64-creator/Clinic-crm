/**
 * Rules every automated message follows (V1 spec, "Rules every automation
 * follows"). Pure functions so they can be unit-tested; the engine feeds them
 * data from the database.
 */
import { findClinicalWording } from '../clinical';
import { utcToZonedParts, zonedTimeToUtc } from '../fresha/parse-utils';
import type { Channel, Purpose } from './recipes';

export const QUIET_START_HOUR = 20; // 8 pm
export const QUIET_END_HOUR = 8; // 8 am
export const MARKETING_CAP_DAYS = 7;

export interface ConsentState {
  /** Latest consent row for (channel, purpose), or null if never captured. */
  status: 'granted' | 'withdrawn' | null;
}

export type SkipReason =
  | 'no_mobile'
  | 'no_email'
  | 'email_bounced'
  | 'no_marketing_consent'
  | 'opted_out'
  | 'weekly_marketing_cap';

export const SKIP_LABELS: Record<SkipReason, string> = {
  no_mobile: 'No mobile number',
  no_email: 'No email address',
  email_bounced: 'Email address bounced or was reported as spam',
  no_marketing_consent: 'No marketing consent for this channel',
  opted_out: 'Opted out of messages on this channel',
  weekly_marketing_cap: 'Already had a marketing message this week',
};

/**
 * Whether a message may go to this client at all. Transactional messages need
 * a contact and no opt-out; marketing also needs granted consent and respects
 * the 1-per-7-days cap.
 */
export function checkSend(input: {
  channel: Channel;
  purpose: Purpose;
  phoneE164: string | null;
  email: string | null;
  marketingConsent: ConsentState;
  transactionalConsent: ConsentState;
  lastMarketingAt: Date | null;
  now: Date;
  /** The address bounced or complained (email_suppressions / clients.email_invalid_at). */
  emailUnusable?: boolean;
}): { ok: true } | { ok: false; reason: SkipReason } {
  if (input.channel === 'sms' && !input.phoneE164) return { ok: false, reason: 'no_mobile' };
  if (input.channel === 'email' && !input.email) return { ok: false, reason: 'no_email' };
  if (input.channel === 'email' && input.emailUnusable) return { ok: false, reason: 'email_bounced' };
  if (input.transactionalConsent.status === 'withdrawn') return { ok: false, reason: 'opted_out' };
  if (input.purpose === 'marketing') {
    if (input.marketingConsent.status === 'withdrawn') return { ok: false, reason: 'opted_out' };
    if (input.marketingConsent.status !== 'granted') return { ok: false, reason: 'no_marketing_consent' };
    if (input.lastMarketingAt && input.now.getTime() - input.lastMarketingAt.getTime() < MARKETING_CAP_DAYS * 86400e3) {
      return { ok: false, reason: 'weekly_marketing_cap' };
    }
  }
  return { ok: true };
}

/** Moves a send time out of quiet hours (8 pm to 8 am clinic time) to 8 am. */
export function outsideQuietHours(at: Date, tz: string): Date {
  const p = utcToZonedParts(at, tz);
  if (p.h >= QUIET_END_HOUR && p.h < QUIET_START_HOUR) return at;
  // Evening: next day 8 am. Early morning: same day 8 am.
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d + (p.h >= QUIET_START_HOUR ? 1 : 0)));
  return zonedTimeToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), QUIET_END_HOUR, 0, tz);
}

export interface MergeData {
  first_name: string;
  clinic_name: string;
  service?: string | null;
  booking_time?: string | null;
  pack_credits?: number | null;
  pack_expiry?: string | null;
  booking_link?: string | null;
  review_link?: string | null;
  session_link?: string | null;
  parking?: string | null;
}

/** Fills {merge_fields}. Unknown or empty fields become blank, never "{field}". */
export function renderTemplate(body: string, data: MergeData): string {
  return body
    .replace(/\{(\w+)\}/g, (_, k: string) => {
      const v = (data as unknown as Record<string, unknown>)[k];
      return v === undefined || v === null ? '' : String(v);
    })
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.,!?])/g, '$1')
    .trim();
}

/**
 * Marketing messages must name the clinic and carry a working opt-out
 * (Spam Act). Adds them when the wording doesn't already.
 */
export function withMarketingFooter(text: string, channel: Channel, clinicName: string): string {
  let out = text;
  if (!out.toLowerCase().includes(clinicName.toLowerCase())) out += ` - ${clinicName}.`; // plain hyphen: an en dash would make every text Unicode (70 characters a part)
  if (channel === 'sms' && !/reply\s+stop/i.test(out)) out += ' Reply STOP to opt out.';
  if (channel === 'email' && !/unsubscribe/i.test(out)) out += '\n\nUnsubscribe: {unsubscribe_link}';
  return out;
}

/** SMS segments: 160 chars (GSM) or 70 when the text needs Unicode. */
export function smsSegments(text: string): number {
  const unicode = /[^\x0A\x0D\x20-\x7E£¥èéùìòÇØøÅå€]/.test(text);
  const single = unicode ? 70 : 160;
  const multi = unicode ? 67 : 153;
  return text.length <= single ? 1 : Math.ceil(text.length / multi);
}

const OUTCOME_CLAIMS: [RegExp, string][] = [
  [/\bcur(e|es|ed|ing)\b/i, 'promises a cure'],
  [/\bheal(s|ed|ing)?\b/i, 'promises healing'],
  [/\bpain[- ]free\b|\bno more pain\b|\bpain (is )?gone\b/i, 'promises pain relief'],
  [/\bguarantee\w*/i, 'guarantees a result'],
  [/\brecover(y|ed)? from\b/i, 'claims recovery'],
  [/\btreat(s|ment for)\b/i, 'claims to treat a condition'],
  [/\bclinically proven\b|\bscientifically proven\b/i, 'claims proof'],
];

/**
 * Health-advertising guard rail for outgoing wording: outcome claims and
 * clinical words hold the message for the owner instead of sending.
 */
/** Outcome claims only (cure, heal, guaranteed …). These block a page from being published. */
export function outcomeClaims(text: string): string[] {
  return OUTCOME_CLAIMS.filter(([re]) => re.test(text)).map(([, label]) => label);
}

export function complianceFlags(text: string): string[] {
  const flags = new Set<string>();
  for (const [re, label] of OUTCOME_CLAIMS) if (re.test(text)) flags.add(label);
  for (const w of findClinicalWording(text)) flags.add(`mentions ${w}`);
  return [...flags];
}
