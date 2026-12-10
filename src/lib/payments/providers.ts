/**
 * Payment providers and the connector interface every route plugs into.
 *
 * Today every provider comes in by CSV export. Live links are built one by one
 * (see the plan: Square webhooks, then Stripe Terminal with Tendwise's own
 * checkout, then Tyro, then bank terminals through Linkly Cloud). Each one only
 * has to turn the provider's data into PaymentEvents; recordPayments() stores,
 * de-duplicates and matches them the same way for all of them.
 */

export type PaymentProvider =
  | 'nab' | 'westpac' | 'cba' | 'anz' | 'tyro' | 'square' | 'stripe' | 'zeller' | 'smartpay' | 'fresha' | 'other';

export const PROVIDERS: PaymentProvider[] = ['nab', 'westpac', 'cba', 'anz', 'tyro', 'square', 'zeller', 'smartpay', 'stripe', 'fresha', 'other'];

export interface ProviderInfo {
  label: string;
  /** Where to find the CSV export, in the clinic's words. */
  exportHelp: string;
  /** What a live link will look like, once built. */
  live: string;
}

export const PROVIDER_INFO: Record<PaymentProvider, ProviderInfo> = {
  nab: {
    label: 'NAB',
    exportHelp: 'NAB Connect → Reports → Merchant servicing → transaction report → Export CSV (or NAB Hive → Payments → Transactions → Download CSV).',
    live: 'Live only for charges started in Tendwise, through Linkly Cloud. Needs NAB’s integrated terminal and a Linkly Cloud login from NAB.',
  },
  westpac: {
    label: 'Westpac',
    exportHelp: 'Westpac Online Banking → Merchant services → Transactions → Export filtered transactions (CSV). Ready the next business day.',
    live: 'Live only for charges started in Tendwise, through Linkly Cloud.',
  },
  cba: {
    label: 'CommBank',
    exportHelp: 'CommBiz or CommBank app → Merchant → Transactions → Export (CSV).',
    live: 'Live only for charges started in Tendwise, through Linkly Cloud.',
  },
  anz: {
    label: 'ANZ',
    exportHelp: 'ANZ merchant portal → Transactions → Export (CSV).',
    live: 'Not confirmed yet.',
  },
  tyro: {
    label: 'Tyro',
    exportHelp: 'Tyro portal → Reports → Transactions → Download CSV.',
    live: 'Planned: Tyro’s cloud terminal link, once Tyro certifies Tendwise.',
  },
  square: {
    label: 'Square',
    exportHelp: 'Square Dashboard → Payments → Transactions → Export → Transactions CSV.',
    live: 'Planned next: connect Square once and every payment shows up within seconds.',
  },
  stripe: {
    label: 'Stripe',
    exportHelp: 'Stripe Dashboard → Payments → Export (CSV).',
    live: 'Planned with Tendwise’s own booking and checkout (card reader or Tap to Pay on iPhone).',
  },
  zeller: {
    label: 'Zeller',
    exportHelp: 'Zeller Dashboard → Transactions → Export (CSV).',
    live: 'Possible later through Zeller’s developer tools.',
  },
  smartpay: {
    label: 'Smartpay',
    exportHelp: 'Smartpay merchant portal → Transactions → Export (CSV).',
    live: 'Possible later.',
  },
  fresha: {
    label: 'Fresha',
    exportHelp: 'Fresha → Reports → Sales → Payments / Transactions list → Export CSV.',
    live: 'Not possible: Fresha has no API for this.',
  },
  other: {
    label: 'Other',
    exportHelp: 'Any transaction export with a date, a time and an amount works. Check the columns before importing.',
    live: '—',
  },
};

export function isProvider(s: string): s is PaymentProvider {
  return (PROVIDERS as string[]).includes(s);
}

/** One card payment or refund, however it arrived. */
export interface PaymentEvent {
  /** Provider's transaction reference, or a fingerprint when there is none. */
  externalId: string;
  paidAt: Date;
  /** Negative for refunds. */
  amountCents: number;
  kind: 'payment' | 'refund';
  cardType: string | null;
  cardLast4: string | null;
  terminal: string | null;
}

/**
 * What a live link implements. A connector does one or more of:
 *  - pull: fetch payments since a cursor (Tyro reporting, Square list payments)
 *  - push: turn a webhook body into payments (Square payment.created)
 *  - charge: send an amount to a terminal and wait for the result (Stripe Terminal, Tyro, Linkly)
 * Nothing here moves money by itself; a charge is always started by a person at the desk.
 */
export interface PaymentConnector {
  provider: PaymentProvider;
  pull?(credentials: unknown, cursor: string | null): Promise<{ events: PaymentEvent[]; cursor: string | null }>;
  webhook?(credentials: unknown, headers: Headers, body: string): Promise<PaymentEvent[]>;
  charge?(credentials: unknown, req: { amountCents: number; reference: string; terminal: string }): Promise<PaymentEvent | { declined: string }>;
}
