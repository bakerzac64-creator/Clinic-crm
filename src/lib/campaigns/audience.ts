/**
 * Who a text campaign goes to, and the pure rules for each recipient.
 *
 * An audience is a small JSON description stored on the campaign, e.g.
 * {"kind":"lapsed","days":60}. It is turned into SQL here and always runs
 * inside a tenant transaction, so row-level security keeps it to one clinic.
 */
import { isAuMobile } from '../textback/guard';
import { checkSend, renderTemplate, smsSegments, SKIP_LABELS, withMarketingFooter, type ConsentState, type SkipReason } from '../messaging/rules';

export type AudienceKind = 'all' | 'lapsed' | 'recent' | 'never_booked' | 'pack_credits' | 'service';

export interface Audience {
  kind: AudienceKind;
  /** For lapsed / recent: days since the last visit. */
  days?: number;
  /** For service: clients who have booked this service. */
  serviceId?: string;
}

export const AUDIENCE_LABELS: Record<AudienceKind, string> = {
  all: 'Everyone',
  lapsed: 'Haven’t been in for a while',
  recent: 'Came in recently',
  never_booked: 'Enquired but never booked',
  pack_credits: 'Have pack sessions left',
  service: 'Have had a particular service',
};

export const DAY_CHOICES = [30, 60, 90, 180] as const;

/** Mobile Message's price per text for 500 to 999 credits (A$, ex GST), checked 3 Dec 2026. Used for the estimate only. */
export const PRICE_PER_CREDIT_CENTS = 4;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reads an audience from a form or stored JSON. Anything odd falls back to safe values. */
export function parseAudience(input: unknown): Audience {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const kind = (Object.keys(AUDIENCE_LABELS) as AudienceKind[]).includes(o.kind as AudienceKind) ? (o.kind as AudienceKind) : 'all';
  const a: Audience = { kind };
  if (kind === 'lapsed' || kind === 'recent') {
    const d = Number(o.days);
    a.days = Number.isInteger(d) && d >= 7 && d <= 730 ? d : 60;
  }
  if (kind === 'service') a.serviceId = typeof o.serviceId === 'string' && UUID.test(o.serviceId) ? o.serviceId : undefined;
  return a;
}

export function describeAudience(a: Audience, serviceName?: string | null): string {
  switch (a.kind) {
    case 'lapsed': return `No visit in the last ${a.days} days and nothing booked`;
    case 'recent': return `Visited in the last ${a.days} days`;
    case 'service': return serviceName ? `Have booked ${serviceName}` : 'Have booked a service (choose one)';
    default: return AUDIENCE_LABELS[a.kind];
  }
}

/**
 * SQL listing the audience's client ids. $1 = now. A service audience adds $2.
 * Merged and deleted clients never count.
 */
export function audienceSql(a: Audience): { sql: string; params: unknown[] } {
  const visits = (cond: string) => `EXISTS (SELECT 1 FROM bookings b WHERE b.client_id = c.id AND ${cond})`;
  let where = 'TRUE';
  const params: unknown[] = [];
  switch (a.kind) {
    case 'lapsed':
      where = `${visits(`b.status = 'completed'`)}
               AND NOT ${visits(`b.status = 'completed' AND b.ends_at >= $1 - make_interval(days => ${a.days})`)}
               AND NOT ${visits(`b.status = 'booked' AND b.starts_at > $1`)}`;
      break;
    case 'recent':
      where = visits(`b.status = 'completed' AND b.ends_at >= $1 - make_interval(days => ${a.days}) AND b.ends_at <= $1`);
      break;
    case 'never_booked':
      where = `NOT ${visits(`b.status IN ('booked','completed')`)}`;
      break;
    case 'pack_credits':
      where = `EXISTS (SELECT 1 FROM pack_purchases p WHERE p.client_id = c.id AND p.credits_total - p.credits_used > 0
                       AND (p.expires_at IS NULL OR p.expires_at > $1))`;
      break;
    case 'service':
      if (!a.serviceId) return { sql: `SELECT NULL::uuid AS id WHERE $1::timestamptz IS NULL AND FALSE`, params: [] };
      params.push(a.serviceId);
      where = visits(`b.service_id = $2 AND b.status IN ('booked','completed')`);
      break;
  }
  // $1 is always typed here, even for audiences that don't use the date.
  return { sql: `SELECT c.id FROM clients c WHERE $1::timestamptz IS NOT NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL AND ${where}`, params };
}

export type CampaignSkip = SkipReason | 'not_au_mobile';

export const CAMPAIGN_SKIP_LABELS: Record<CampaignSkip, string> = {
  ...SKIP_LABELS,
  no_marketing_consent: 'Haven’t agreed to marketing texts',
  opted_out: 'Opted out of texts',
  not_au_mobile: 'Number isn’t an Australian mobile',
};

export interface RecipientFacts {
  phoneE164: string | null;
  marketingConsent: ConsentState;
  /** Newest yes/no across the non-marketing SMS purposes (enquiry replies, reminders). */
  otherSmsConsent: ConsentState;
  lastMarketingAt: Date | null;
}

/** May this person get a marketing text now? Same rules as marketing automations, plus an AU mobile. */
export function checkRecipient(r: RecipientFacts, now: Date): { ok: true } | { ok: false; reason: CampaignSkip } {
  if (!r.phoneE164) return { ok: false, reason: 'no_mobile' };
  if (r.otherSmsConsent.status === 'withdrawn') return { ok: false, reason: 'opted_out' };
  const base = checkSend({
    channel: 'sms', purpose: 'marketing', phoneE164: r.phoneE164, email: null,
    marketingConsent: r.marketingConsent, transactionalConsent: { status: null },
    lastMarketingAt: r.lastMarketingAt, now,
  });
  if (!base.ok) return base;
  if (!isAuMobile(r.phoneE164)) return { ok: false, reason: 'not_au_mobile' };
  return { ok: true };
}

/** The text one person receives: merge fields filled, clinic named, STOP added. */
export function personalise(body: string, d: { firstName: string; clinicName: string; bookingUrl: string | null }): string {
  const text = renderTemplate(body, { first_name: d.firstName, clinic_name: d.clinicName, booking_link: d.bookingUrl });
  return plainText(withMarketingFooter(text, 'sms', d.clinicName));
}

/**
 * Phones type curly quotes and dashes, which would switch a text to Unicode
 * and halve what fits in one part (so double the cost). Swap them for plain ones.
 */
export function plainText(t: string): string {
  return t.replace(/[‘’‚′]/g, "'").replace(/[“”„″]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/\u00a0/g, ' ');
}

/** Credits (SMS parts) and an estimated cost in cents for a list of finished texts. */
export function estimate(texts: string[]): { credits: number; cents: number } {
  const credits = texts.reduce((n, t) => n + smsSegments(t), 0);
  return { credits, cents: credits * PRICE_PER_CREDIT_CENTS };
}

/** Merge fields a campaign may use. Anything else is left blank, so we warn about it. */
export const MERGE_FIELDS = ['first_name', 'clinic_name', 'booking_link'] as const;

export function unknownMergeFields(body: string): string[] {
  return [...new Set([...body.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].filter((f) => !(MERGE_FIELDS as readonly string[]).includes(f));
}
