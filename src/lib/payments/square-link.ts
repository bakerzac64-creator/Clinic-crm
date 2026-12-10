/**
 * A clinic's Square connection: saving it, keeping the token fresh, taking in
 * webhook events, and the catch-up sync. All tenant-scoped.
 */
import { decrypt, encrypt } from '../crypto';
import type { Db } from '../db';
import { normalizeAuPhone, normalizeEmail } from '../phone';
import { recordPayments, type ClientHint, type RecordStats } from './record';
import {
  getCustomer, getPayment, listPayments, listRefunds, paymentToEvent, refreshTokens, refundToEvent,
  type SquareConfig, type SquarePayment, type SquareRefund, type SquareTokens,
} from './square';

type Fetch = typeof fetch;
const DAY = 86_400_000;

export interface SquareLink {
  id: string;
  status: string;
  merchantId: string | null;
  lastSyncAt: Date | null;
  lastError: string | null;
}

export async function loadSquareLink(db: Db): Promise<SquareLink | null> {
  const r = await db.one<{ id: string; status: string; external_account_id: string | null; last_sync_at: Date | null; last_error: string | null }>(
    `SELECT id, status, external_account_id, last_sync_at, last_error FROM integrations WHERE type = 'square'`,
  );
  return r ? { id: r.id, status: r.status, merchantId: r.external_account_id, lastSyncAt: r.last_sync_at, lastError: r.last_error } : null;
}

/** Saves a new connection. The first sync then brings in the last 7 days. */
export async function saveSquareConnection(db: Db, clinicId: string, t: SquareTokens, now = new Date()): Promise<void> {
  await db.query(
    `INSERT INTO integrations (clinic_id, type, credentials_enc, status, external_account_id, sync_cursor, last_error)
     VALUES ($1, 'square', $2, 'connected', $3, $4, NULL)
     ON CONFLICT (clinic_id, type) DO UPDATE SET credentials_enc = EXCLUDED.credentials_enc, status = 'connected',
       external_account_id = EXCLUDED.external_account_id,
       sync_cursor = coalesce(integrations.sync_cursor, EXCLUDED.sync_cursor), last_error = NULL, updated_at = now()`,
    [clinicId, encrypt(JSON.stringify(t)), t.merchantId, new Date(now.getTime() - 7 * DAY).toISOString()],
  );
}

export async function markSquareDisconnected(db: Db, reason: string | null = null): Promise<void> {
  await db.query(
    `UPDATE integrations SET status = 'not_connected', credentials_enc = NULL, last_error = $1, updated_at = now() WHERE type = 'square'`,
    [reason],
  );
}

/** The access token, refreshed first when it has under 7 days left (Square tokens last 30). */
export async function squareToken(db: Db, cfg: SquareConfig, f: Fetch = fetch, now = new Date()): Promise<string | null> {
  const r = await db.one<{ credentials_enc: string | null }>(`SELECT credentials_enc FROM integrations WHERE type = 'square' AND status = 'connected'`);
  if (!r?.credentials_enc) return null;
  const t = JSON.parse(decrypt(r.credentials_enc)) as SquareTokens;
  if (new Date(t.expiresAt).getTime() - now.getTime() > 7 * DAY) return t.accessToken;
  const fresh = await refreshTokens(cfg, t.refreshToken, f);
  await db.query(`UPDATE integrations SET credentials_enc = $1, updated_at = now() WHERE type = 'square'`, [encrypt(JSON.stringify(fresh))]);
  return fresh.accessToken;
}

async function hintFor(cfg: SquareConfig, token: string, p: SquarePayment, f: Fetch): Promise<ClientHint | null> {
  if (!p.customer_id) return null;
  const c = await getCustomer(cfg, token, p.customer_id, f);
  if (!c) return null;
  const name = [c.given_name, c.family_name].filter(Boolean).join(' ').trim() || null;
  return { name, email: normalizeEmail(c.email_address), phoneE164: normalizeAuPhone(c.phone_number) };
}

async function recordSquarePayments(db: Db, clinicId: string, cfg: SquareConfig, token: string, payments: SquarePayment[], f: Fetch): Promise<RecordStats> {
  const events = [];
  for (const p of payments) {
    const e = paymentToEvent(p);
    if (!e) continue;
    const known = await db.one(`SELECT 1 FROM payments WHERE provider = 'square' AND external_id = $1`, [e.externalId]);
    if (known) { events.push(e); continue; } // counted as a duplicate, no customer lookup needed
    events.push({ ...e, clientHint: await hintFor(cfg, token, p, f) });
  }
  return recordPayments(db, clinicId, events, { provider: 'square', via: 'live' });
}

async function recordSquareRefunds(db: Db, clinicId: string, cfg: SquareConfig, token: string, refunds: SquareRefund[], f: Fetch): Promise<RecordStats> {
  const events = [];
  for (const r of refunds) {
    if (r.status !== 'COMPLETED') continue;
    const original = r.payment_id ? await getPayment(cfg, token, r.payment_id, f).catch(() => null) : null;
    const e = refundToEvent(r, original);
    if (e) events.push(e);
  }
  return recordPayments(db, clinicId, events, { provider: 'square', via: 'live' });
}

export interface SquareWebhookEvent {
  merchant_id?: string;
  type?: string;
  event_id?: string;
  data?: { type?: string; id?: string; object?: { payment?: SquarePayment; refund?: SquareRefund } };
}

/** One webhook event for this clinic. Returns what happened, for the log. */
export async function handleSquareEvent(db: Db, clinicId: string, cfg: SquareConfig, ev: SquareWebhookEvent, f: Fetch = fetch): Promise<string> {
  if (ev.type === 'oauth.authorization.revoked') {
    await markSquareDisconnected(db, 'Disconnected in Square');
    return 'disconnected';
  }
  const token = await squareToken(db, cfg, f);
  if (!token) return 'not connected';
  if (ev.type === 'payment.created' || ev.type === 'payment.updated') {
    const p = ev.data?.object?.payment ?? (ev.data?.id ? await getPayment(cfg, token, ev.data.id, f) : null);
    if (!p) return 'no payment';
    const s = await recordSquarePayments(db, clinicId, cfg, token, [p], f);
    return s.created ? 'recorded' : 'skipped';
  }
  if (ev.type === 'refund.created' || ev.type === 'refund.updated') {
    const r = ev.data?.object?.refund;
    if (!r) return 'no refund';
    const s = await recordSquareRefunds(db, clinicId, cfg, token, [r], f);
    return s.created ? 'recorded' : 'skipped';
  }
  return 'ignored';
}

/**
 * Catch-up: everything since the last sync (with a 15-minute overlap), so a
 * missed webhook never means a missing payment. Re-seen payments are skipped.
 */
export async function syncSquare(db: Db, clinicId: string, cfg: SquareConfig, f: Fetch = fetch, now = new Date()): Promise<RecordStats | null> {
  const row = await db.one<{ sync_cursor: string | null }>(`SELECT sync_cursor FROM integrations WHERE type = 'square' AND status = 'connected'`);
  if (!row) return null;
  try {
    const token = await squareToken(db, cfg, f, now);
    if (!token) return null;
    const since = new Date(Math.max(new Date(row.sync_cursor ?? 0).getTime() - 15 * 60000, now.getTime() - 30 * DAY)).toISOString();
    const total: RecordStats = { rows: 0, created: 0, duplicates: 0, matched: 0, unmatched: 0, refunds: 0 };
    const add = (s: RecordStats) => { for (const k of Object.keys(total) as (keyof RecordStats)[]) total[k] += s[k]; };
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const r = await listPayments(cfg, token, since, cursor, f);
      add(await recordSquarePayments(db, clinicId, cfg, token, r.payments ?? [], f));
      cursor = r.cursor ?? null;
      if (!cursor) break;
    }
    cursor = null;
    for (let page = 0; page < 5; page++) {
      const r = await listRefunds(cfg, token, since, cursor, f);
      add(await recordSquareRefunds(db, clinicId, cfg, token, r.refunds ?? [], f));
      cursor = r.cursor ?? null;
      if (!cursor) break;
    }
    await db.query(`UPDATE integrations SET sync_cursor = $1, last_sync_at = now(), last_error = NULL WHERE type = 'square'`, [now.toISOString()]);
    return total;
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 300) : 'Sync failed';
    await db.query(`UPDATE integrations SET last_error = $1, last_sync_at = now() WHERE type = 'square'`, [msg]);
    // Square said the token is no good: the clinic needs to connect again.
    if (/401|UNAUTHORIZED|ACCESS_TOKEN_REVOKED|ACCESS_TOKEN_EXPIRED/.test(msg)) await markSquareDisconnected(db, 'Square needs connecting again');
    return null;
  }
}
