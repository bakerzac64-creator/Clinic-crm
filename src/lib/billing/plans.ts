/**
 * Tendwise plans. Prices are per clinic, in cents, ex GST (Tendwise isn't
 * GST-registered yet). Annual is prepaid with 2 months free (10 × monthly).
 * Founding offer: the first month free, then full price.
 *
 * The same numbers live in SQL (plan_price_cents in 0020_signup_founder.sql)
 * so a clinic can't pick its own price; tests/signup.test.ts keeps them equal.
 */

export const PLANS = [
  {
    key: 'starter', name: 'Starter', monthlyCents: 24900,
    blurb: 'Client records, enquiries pipeline, booking sync, automated texts and emails, review requests, AI text-back.',
  },
  {
    key: 'growth', name: 'Growth', monthlyCents: 34900,
    blurb: 'Everything in Starter, plus the AI assistant, owner dashboard, session pages and campaigns.',
  },
  {
    key: 'pro', name: 'Pro', monthlyCents: 54900,
    blurb: 'Everything in Growth, plus payments links, AI phone minutes and priority set-up help.',
  },
] as const;

export type PlanKey = (typeof PLANS)[number]['key'];
export type BillingCycle = 'monthly' | 'annual';
export const DEFAULT_PLAN: PlanKey = 'growth';
export const TRIAL_MONTHS = 1;
/** Annual prepaid = this many months of the monthly price. */
export const ANNUAL_MONTHS_CHARGED = 10;

export const isPlanKey = (k: string): k is PlanKey => PLANS.some((p) => p.key === k);
export const isCycle = (c: string): c is BillingCycle => c === 'monthly' || c === 'annual';
export const planName = (k: string | null | undefined) => PLANS.find((p) => p.key === k)?.name ?? '—';

/** Price charged per billing cycle. */
export function priceCents(plan: PlanKey, cycle: BillingCycle): number {
  const m = PLANS.find((p) => p.key === plan)!.monthlyCents;
  return cycle === 'annual' ? m * ANNUAL_MONTHS_CHARGED : m;
}

/** Monthly recurring revenue one subscription is worth (annual spread over 12). */
export function monthlyValueCents(s: { price_cents: number; billing_cycle: string }): number {
  return s.billing_cycle === 'annual' ? Math.round(s.price_cents / 12) : s.price_cents;
}

export const dollars = (cents: number, opts: { cents?: boolean } = {}) =>
  `A$${(cents / 100).toLocaleString('en-AU', { minimumFractionDigits: opts.cents ? 2 : 0, maximumFractionDigits: opts.cents ? 2 : 0 })}`;

/** Whole days left until `end` (0 on the last day, negative once past). */
export function daysLeft(end: Date | string | null, now = new Date()): number | null {
  if (!end) return null;
  return Math.ceil((new Date(end).getTime() - now.getTime()) / 86_400_000);
}

export type SubStatus = 'trialing' | 'active' | 'past_due' | 'cancelled' | 'comped';
export const STATUS_LABELS: Record<SubStatus, string> = {
  trialing: 'Free trial',
  active: 'Paying',
  past_due: 'Payment failed',
  cancelled: 'Cancelled',
  comped: 'Free (comped)',
};
