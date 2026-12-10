/**
 * Which appointment (or pack sale) a card payment was for. Pure, so it is easy
 * to test: the database side (record.ts) loads the candidates around the
 * payment's time and calls rankCandidates().
 *
 * A payment is matched automatically only when exactly one unpaid candidate
 * has the same price and sits in the payment's time window, and a customer
 * name on the payment (when the export has one) doesn't point elsewhere.
 * Everything else waits for a person, with the best guesses listed first.
 */

export interface Candidate {
  kind: 'booking' | 'pack';
  id: string;
  clientId: string;
  clientName: string;
  /** Booking start, or when the pack was sold. */
  at: Date;
  endsAt: Date;
  priceCents: number | null;
  /** Already covered by another payment. */
  paid: boolean;
  label: string;
}

export interface Ranked extends Candidate {
  exact: boolean;
  /** Minutes between the payment and the appointment (0 while it is running). */
  minutesAway: number;
}

/** Payments are usually taken just before, during, or up to a few hours after a session. */
export const BEFORE_MIN = 120;
export const AFTER_MIN = 180;

function minutesAway(paidAt: Date, c: Candidate) {
  const t = paidAt.getTime();
  if (t >= c.at.getTime() && t <= c.endsAt.getTime()) return 0;
  const d = t < c.at.getTime() ? c.at.getTime() - t : t - c.endsAt.getTime();
  return Math.round(d / 60000);
}

function inWindow(paidAt: Date, c: Candidate) {
  const t = paidAt.getTime();
  if (c.kind === 'pack') return Math.abs(t - c.at.getTime()) <= 12 * 3600_000;
  return t >= c.at.getTime() - BEFORE_MIN * 60000 && t <= c.endsAt.getTime() + AFTER_MIN * 60000;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z]+/g, ' ').trim();

/** Same-day candidates, best first: exact price, in window, unpaid, then closest in time. */
export function rankCandidates(p: { paidAt: Date; amountCents: number }, cands: Candidate[]): Ranked[] {
  return cands
    .map((c) => ({ ...c, exact: c.priceCents !== null && c.priceCents === p.amountCents, minutesAway: minutesAway(p.paidAt, c) }))
    .sort((a, b) =>
      Number(b.exact && !b.paid && inWindow(p.paidAt, b)) - Number(a.exact && !a.paid && inWindow(p.paidAt, a))
      || Number(a.paid) - Number(b.paid)
      || Number(b.exact) - Number(a.exact)
      || a.minutesAway - b.minutesAway);
}

/** The one candidate to match automatically, or null when a person should decide. */
export function autoPick(p: { paidAt: Date; amountCents: number; clientName?: string | null }, cands: Candidate[]): Candidate | null {
  if (p.amountCents <= 0) return null;
  let sure = cands.filter((c) => !c.paid && c.priceCents === p.amountCents && inWindow(p.paidAt, c));
  if (p.clientName) {
    const named = norm(p.clientName);
    const byName = sure.filter((c) => norm(c.clientName) === named);
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) return null;
    // The name belongs to someone else that day (paid already, or another price): don't guess.
    if (cands.some((c) => norm(c.clientName) === named)) sure = [];
    // A name that matches nobody (spelt differently in the export): fall back to time and price.
  }
  return sure.length === 1 ? sure[0] : null;
}
