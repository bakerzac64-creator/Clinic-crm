/**
 * The founder console's sums and nudges, as pure functions over the rows
 * platform_founder_clinics() returns (clinic metadata, owner contact, plan,
 * set-up flags and counts; never client data).
 */
import { daysLeft, monthlyValueCents, type SubStatus } from './billing/plans';

export interface FounderClinic {
  clinic_id: string; name: string; clinic_type: string; booking_system: string | null; signup_source: string | null;
  contact_phone: string | null; clinic_status: string; created_at: Date;
  owner_name: string | null; owner_email: string | null; owner_mfa: boolean | null;
  tier: string | null; billing_cycle: string | null; price_cents: number | null; sub_status: SubStatus | null;
  trial_ends_at: Date | null; paid_since: Date | null; card_on_file: boolean; cancelled_at: Date | null; cancel_reason: string | null;
  staff_count: number; client_count: number; bookings_30d: number; leads_30d: number; messages_sent_30d: number;
  last_login_at: Date | null; last_booking_data_at: Date | null;
  booking_connected: boolean; payments_linked: boolean; texts_on: boolean; website_form_live: boolean; email_ready: boolean;
  last_contact_at: Date | null; notes_count: number;
}

const DAY = 86_400_000;
const ago = (d: Date | null, now: Date) => (d ? Math.floor((now.getTime() - new Date(d).getTime()) / DAY) : null);

/** Set-up steps, in the order a new clinic does them. */
export const SETUP_STEPS = [
  { key: 'owner_mfa', label: 'Signed in with 2FA' },
  { key: 'booking_connected', label: 'Booking data flowing' },
  { key: 'website_form_live', label: 'Website form live' },
  { key: 'texts_on', label: 'Texts switched on' },
  { key: 'payments_linked', label: 'Payments linked' },
] as const;

export function setupDone(c: FounderClinic): boolean[] {
  return SETUP_STEPS.map((s) => !!c[s.key]);
}

export const isPaying = (c: Pick<FounderClinic, 'sub_status'>) => c.sub_status === 'active' || c.sub_status === 'past_due';
export const isLive = (c: Pick<FounderClinic, 'sub_status'>) => c.sub_status !== 'cancelled';

export type Health = 'green' | 'amber' | 'red';

/**
 * Green: used this week with bookings flowing. Amber: quiet or half set up.
 * Red: payment failed, nobody in for 14+ days, or booking data stopped.
 */
export function health(c: FounderClinic, now = new Date()): { level: Health; why: string } {
  if (c.sub_status === 'cancelled') return { level: 'red', why: 'Cancelled' };
  if (c.sub_status === 'past_due') return { level: 'red', why: 'Card payment failed' };
  const login = ago(c.last_login_at, now);
  const age = ago(c.created_at, now) ?? 0;
  const feed = ago(c.last_booking_data_at, now);
  if (login === null ? age >= 3 : login >= 14) return { level: 'red', why: login === null ? 'Never signed in' : `No sign-in for ${login} days` };
  if (c.booking_connected && feed !== null && feed >= 4) return { level: 'red', why: `Booking data stopped ${feed} days ago` };
  if (!c.booking_connected && age >= 3) return { level: 'amber', why: 'Booking system not connected' };
  if (login !== null && login >= 7) return { level: 'amber', why: `Quiet: last sign-in ${login} days ago` };
  const steps = setupDone(c).filter(Boolean).length;
  if (steps < 3 && age >= 7) return { level: 'amber', why: `Set-up ${steps} of ${SETUP_STEPS.length}` };
  return { level: 'green', why: 'Active' };
}

export interface Metrics {
  mrrCents: number; arrCents: number; paying: number; trials: number; comped: number;
  trialMrrCents: number; trialsEndingSoon: number; signups30d: number; signupsThisMonth: number;
  churned30d: number; churnRate30d: number | null; arpaCents: number | null; atRisk: number;
}

export function metrics(rows: FounderClinic[], now = new Date(), tz = 'Australia/Brisbane'): Metrics {
  const paying = rows.filter(isPaying);
  const trials = rows.filter((c) => c.sub_status === 'trialing');
  const mrr = paying.reduce((s, c) => s + monthlyValueCents({ price_cents: c.price_cents ?? 0, billing_cycle: c.billing_cycle ?? 'monthly' }), 0);
  const trialMrr = trials.reduce((s, c) => s + monthlyValueCents({ price_cents: c.price_cents ?? 0, billing_cycle: c.billing_cycle ?? 'monthly' }), 0);
  const monthKey = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit' }).format(d);
  const churned = rows.filter((c) => c.sub_status === 'cancelled' && c.cancelled_at && now.getTime() - new Date(c.cancelled_at).getTime() <= 30 * DAY);
  // Paying 30 days ago ≈ paying now + those who left since (and had paid).
  const base = paying.length + churned.filter((c) => c.paid_since).length;
  return {
    mrrCents: mrr,
    arrCents: mrr * 12,
    paying: paying.length,
    trials: trials.length,
    comped: rows.filter((c) => c.sub_status === 'comped').length,
    trialMrrCents: trialMrr,
    trialsEndingSoon: trials.filter((c) => { const d = daysLeft(c.trial_ends_at, now); return d !== null && d <= 7; }).length,
    signups30d: rows.filter((c) => now.getTime() - new Date(c.created_at).getTime() <= 30 * DAY).length,
    signupsThisMonth: rows.filter((c) => monthKey(new Date(c.created_at)) === monthKey(now)).length,
    churned30d: churned.length,
    churnRate30d: base ? churned.filter((c) => c.paid_since).length / base : null,
    arpaCents: paying.length ? Math.round(mrr / paying.length) : null,
    atRisk: rows.filter((c) => isLive(c) && health(c, now).level === 'red').length,
  };
}

export interface AutoTodo { clinicId: string; clinic: string; text: string; priority: 1 | 2 | 3 }

/** Things the founder should do, worked out from the data (manual to-dos are separate). */
export function autoTodos(rows: FounderClinic[], now = new Date()): AutoTodo[] {
  const out: AutoTodo[] = [];
  for (const c of rows) {
    if (c.sub_status === 'cancelled' || c.sub_status === 'comped') continue;
    const age = ago(c.created_at, now) ?? 0;
    const who = c.owner_name ?? 'the owner';
    const t = (text: string, priority: 1 | 2 | 3) => out.push({ clinicId: c.clinic_id, clinic: c.name, text, priority });
    if (!c.last_contact_at && age <= 21) {
      t(`New signup ${age === 0 ? 'today' : `${age} day${age === 1 ? '' : 's'} ago`}: call ${who}${c.contact_phone ? ` on ${c.contact_phone}` : ''} to welcome them and book a set-up call`, 1);
    }
    if (c.sub_status === 'past_due') t(`Card payment failed: ask ${who} to update their card`, 1);
    if (c.sub_status === 'trialing') {
      const d = daysLeft(c.trial_ends_at, now);
      if (d !== null && d <= 7 && !c.card_on_file) t(d < 0 ? `Free month ended ${-d} day${d === -1 ? '' : 's'} ago with no card: decide to extend or follow up` : `Free month ends in ${d} day${d === 1 ? '' : 's'} and there's no card yet: check in`, d <= 3 ? 1 : 2);
    }
    if (!c.booking_connected && age >= 3) t(`Booking system (${c.booking_system ?? 'unknown'}) not connected after ${age} days: offer to help`, 2);
    if (c.booking_connected && c.last_booking_data_at && (ago(c.last_booking_data_at, now) ?? 0) >= 4) {
      t(`Booking data stopped ${ago(c.last_booking_data_at, now)} days ago: check their email forwarding or import`, 1);
    }
    const login = ago(c.last_login_at, now);
    if (age >= 3 && (login === null || login >= 10)) t(login === null ? `${who} hasn't signed in since signing up` : `Nobody has signed in for ${login} days: check in`, 2);
    if (c.owner_mfa === false && age >= 1) t(`${who} hasn't finished 2FA set-up`, 3);
  }
  return out.sort((a, b) => a.priority - b.priority || a.clinic.localeCompare(b.clinic));
}
