/**
 * Square live link: OAuth connect, webhook verification, and turning Square
 * payments and refunds into PaymentEvents.
 *
 * Set up once for Tendwise (not per clinic) in the Square Developer Console:
 *   SQUARE_APP_ID, SQUARE_APP_SECRET      the app's OAuth credentials
 *   SQUARE_WEBHOOK_SIGNATURE_KEY          from the webhook subscription
 *   SQUARE_ENV                            "sandbox" or "production" (default production)
 * The webhook subscription points at  <APP_BASE_URL>/api/inbound/square  and
 * listens to payment.created, payment.updated, refund.created, refund.updated
 * and oauth.authorization.revoked.
 *
 * Read-only scopes: Tendwise can see payments and customers, never take or move money.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PaymentEvent } from './providers';

export const SQUARE_VERSION = '2025-10-16';
export const SQUARE_SCOPES = ['PAYMENTS_READ', 'CUSTOMERS_READ', 'MERCHANT_PROFILE_READ'];

export interface SquareConfig {
  appId: string;
  appSecret: string;
  webhookKey: string | null;
  base: string;
}

export function squareConfig(env: NodeJS.ProcessEnv = process.env): SquareConfig | null {
  if (!env.SQUARE_APP_ID || !env.SQUARE_APP_SECRET) return null;
  const sandbox = env.SQUARE_ENV === 'sandbox';
  return {
    appId: env.SQUARE_APP_ID,
    appSecret: env.SQUARE_APP_SECRET,
    webhookKey: env.SQUARE_WEBHOOK_SIGNATURE_KEY || null,
    base: sandbox ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com',
  };
}

export function authorizeUrl(cfg: SquareConfig, state: string): string {
  const q = new URLSearchParams({ client_id: cfg.appId, scope: SQUARE_SCOPES.join(' '), session: 'false', state });
  return `${cfg.base}/oauth2/authorize?${q}`;
}

/** Square signs notification URL + raw body with HMAC-SHA256, base64. */
export function verifySquareSignature(key: string, notificationUrl: string, rawBody: string, signature: string | null): boolean {
  if (!signature) return false;
  const expected = createHmac('sha256', key).update(notificationUrl + rawBody).digest('base64');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface SquareTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  merchantId: string;
}

type Fetch = typeof fetch;

async function call<T>(cfg: SquareConfig, f: Fetch, path: string, init: { method?: string; token?: string; body?: unknown }): Promise<T> {
  const res = await f(`${cfg.base}${path}`, {
    method: init.method ?? (init.body ? 'POST' : 'GET'),
    headers: {
      'Content-Type': 'application/json',
      'Square-Version': SQUARE_VERSION,
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as T & { errors?: { detail?: string; code?: string }[] };
  if (!res.ok) {
    const e = json.errors?.[0];
    throw new Error(`Square ${path} ${res.status}: ${e?.code ?? ''} ${e?.detail ?? ''}`.trim());
  }
  return json;
}

function toTokens(r: { access_token: string; refresh_token: string; expires_at: string; merchant_id: string }): SquareTokens {
  return { accessToken: r.access_token, refreshToken: r.refresh_token, expiresAt: r.expires_at, merchantId: r.merchant_id };
}

export async function exchangeCode(cfg: SquareConfig, code: string, f: Fetch = fetch): Promise<SquareTokens> {
  return toTokens(await call(cfg, f, '/oauth2/token', {
    body: { client_id: cfg.appId, client_secret: cfg.appSecret, code, grant_type: 'authorization_code' },
  }));
}

export async function refreshTokens(cfg: SquareConfig, refreshToken: string, f: Fetch = fetch): Promise<SquareTokens> {
  const r = await call<{ access_token: string; refresh_token?: string; expires_at: string; merchant_id: string }>(cfg, f, '/oauth2/token', {
    body: { client_id: cfg.appId, client_secret: cfg.appSecret, refresh_token: refreshToken, grant_type: 'refresh_token' },
  });
  return toTokens({ ...r, refresh_token: r.refresh_token ?? refreshToken });
}

export async function revokeTokens(cfg: SquareConfig, accessToken: string, f: Fetch = fetch): Promise<void> {
  await f(`${cfg.base}/oauth2/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Square-Version': SQUARE_VERSION, Authorization: `Client ${cfg.appSecret}` },
    body: JSON.stringify({ client_id: cfg.appId, access_token: accessToken }),
  });
}

// ───────────────────────── Payments ─────────────────────────

export interface SquareMoney { amount: number; currency: string }
export interface SquarePayment {
  id: string;
  created_at: string;
  status: string;
  source_type?: string;
  total_money?: SquareMoney;
  amount_money?: SquareMoney;
  card_details?: { card?: { card_brand?: string; last_4?: string }; entry_method?: string };
  customer_id?: string;
  location_id?: string;
  device_details?: { device_name?: string; device_id?: string };
}
export interface SquareRefund {
  id: string;
  payment_id?: string;
  status: string;
  created_at: string;
  amount_money?: SquareMoney;
}

const BRAND: Record<string, string> = {
  VISA: 'Visa', MASTERCARD: 'Mastercard', AMERICAN_EXPRESS: 'Amex', EFTPOS: 'eftpos', JCB: 'JCB',
  CHINA_UNIONPAY: 'UnionPay', DISCOVER: 'Discover', DISCOVER_DINERS: 'Diners', INTERAC: 'Interac',
};

/** A completed Square payment → PaymentEvent. Pending, failed and cancelled payments are left out. */
export function paymentToEvent(p: SquarePayment): PaymentEvent | null {
  if (p.status !== 'COMPLETED') return null;
  const money = p.total_money ?? p.amount_money;
  if (!money || money.amount <= 0) return null;
  const brand = p.card_details?.card?.card_brand;
  const cardType = brand ? (BRAND[brand] ?? brand.slice(0, 40)) : p.source_type === 'CASH' ? 'Cash' : (p.source_type ?? null);
  const last4 = p.card_details?.card?.last_4;
  return {
    externalId: p.id,
    paidAt: new Date(p.created_at),
    amountCents: money.amount,
    kind: 'payment',
    cardType,
    cardLast4: last4 && /^\d{4}$/.test(last4) ? last4 : null,
    terminal: p.device_details?.device_name?.slice(0, 60) ?? null,
  };
}

export function refundToEvent(r: SquareRefund, original?: SquarePayment | null): PaymentEvent | null {
  if (r.status !== 'COMPLETED' || !r.amount_money) return null;
  const last4 = original?.card_details?.card?.last_4;
  const brand = original?.card_details?.card?.card_brand;
  return {
    externalId: `refund:${r.id}`,
    paidAt: new Date(r.created_at),
    amountCents: -Math.abs(r.amount_money.amount),
    kind: 'refund',
    cardType: brand ? (BRAND[brand] ?? brand) : null,
    cardLast4: last4 && /^\d{4}$/.test(last4) ? last4 : null,
    terminal: null,
  };
}

export async function listPayments(cfg: SquareConfig, token: string, beginTime: string, cursor: string | null, f: Fetch = fetch) {
  const q = new URLSearchParams({ begin_time: beginTime, sort_order: 'ASC', limit: '100' });
  if (cursor) q.set('cursor', cursor);
  return call<{ payments?: SquarePayment[]; cursor?: string }>(cfg, f, `/v2/payments?${q}`, { token });
}

export async function listRefunds(cfg: SquareConfig, token: string, beginTime: string, cursor: string | null, f: Fetch = fetch) {
  const q = new URLSearchParams({ begin_time: beginTime, sort_order: 'ASC', limit: '100' });
  if (cursor) q.set('cursor', cursor);
  return call<{ refunds?: SquareRefund[]; cursor?: string }>(cfg, f, `/v2/refunds?${q}`, { token });
}

export async function getPayment(cfg: SquareConfig, token: string, id: string, f: Fetch = fetch) {
  return (await call<{ payment: SquarePayment }>(cfg, f, `/v2/payments/${encodeURIComponent(id)}`, { token })).payment;
}

export interface SquareCustomer { given_name?: string; family_name?: string; email_address?: string; phone_number?: string }
export async function getCustomer(cfg: SquareConfig, token: string, id: string, f: Fetch = fetch): Promise<SquareCustomer | null> {
  try {
    return (await call<{ customer: SquareCustomer }>(cfg, f, `/v2/customers/${encodeURIComponent(id)}`, { token })).customer;
  } catch {
    return null;
  }
}
