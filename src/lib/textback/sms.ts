/**
 * Sending and receiving SMS through Mobile Message (Australian, Sydney-hosted).
 *
 * Each clinic connects its own Mobile Message account: Tendwise never buys or
 * resells texts (that would make it a telco). The clinic's API username,
 * password, dedicated number and webhook signing secret are stored encrypted
 * in `integrations`.
 *
 * Without a connected account the clinic is in test mode: nothing leaves the
 * CRM, messages are marked as test-only, and staff can type replies as the
 * client to see what the AI would do.
 *
 * API reference: https://mobilemessage.com.au/api-documentation and
 * https://help.mobilemessage.com.au/api/setting-up-webhooks
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { decrypt, encrypt, randomToken } from '../crypto';
import type { Db } from '../db';

export const API_BASE = 'https://api.mobilemessage.com.au';
/** Webhooks whose timestamp is further than this from our clock are refused. */
export const SIGNATURE_TOLERANCE_S = 300;

export interface SmsCredentials {
  username: string;
  password: string;
  /** The clinic's dedicated two-way number, e.g. 61400000010. Replies come back to it. */
  number: string;
  /** Optional webhook signing secret from Settings > API. */
  signingSecret?: string | null;
}

export type SendResult =
  | { ok: true; providerId: string; test: boolean }
  | { ok: false; error: string; blocked?: boolean };

export interface SmsSender {
  readonly test: boolean;
  send(m: { to: string; message: string; customRef: string }): Promise<SendResult>;
}

/** Mobile Message wants 61412345678 or 0412345678; we store +61412345678. */
export function toProviderNumber(e164: string): string {
  return e164.replace(/^\+/, '');
}

/** 61412345678 / 0412345678 → +61412345678 */
export function fromProviderNumber(n: string): string | null {
  const d = String(n ?? '').replace(/\D/g, '');
  if (/^614\d{8}$/.test(d)) return `+${d}`;
  if (/^04\d{8}$/.test(d)) return `+61${d.slice(1)}`;
  return null;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; json(): Promise<unknown> }>;

export function mobileMessageSender(creds: SmsCredentials, fetchImpl: FetchLike = fetch as unknown as FetchLike): SmsSender {
  const auth = Buffer.from(`${creds.username}:${creds.password}`).toString('base64');
  return {
    test: false,
    async send({ to, message, customRef }) {
      try {
        const res = await fetchImpl(`${API_BASE}/v1/messages`, {
          method: 'POST',
          headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json', 'Idempotency-Key': customRef },
          body: JSON.stringify({
            enable_unicode: /[^\x0A\x0D\x20-\x7E]/.test(message),
            messages: [{ to: toProviderNumber(to), message, sender: creds.number, custom_ref: customRef }],
          }),
        });
        const body = (await res.json().catch(() => ({}))) as { results?: { status?: string; message_id?: string; error?: string }[]; error?: string; message?: string };
        if (res.status === 401 || res.status === 403) return { ok: false, error: 'Mobile Message refused the API username or password.' };
        if (res.status === 429) return { ok: false, error: 'Mobile Message is busy (too many requests). Try again shortly.' };
        const r = body.results?.[0];
        if (res.status >= 400 || !r) return { ok: false, error: body.error ?? body.message ?? `Mobile Message error (HTTP ${res.status}).` };
        if (r.status === 'blocked') return { ok: false, blocked: true, error: 'This number has opted out with Mobile Message.' };
        if (r.status !== 'success' || !r.message_id) return { ok: false, error: r.error ?? 'Mobile Message did not accept the message.' };
        return { ok: true, providerId: r.message_id, test: false };
      } catch (e) {
        return { ok: false, error: `Couldn’t reach Mobile Message: ${(e as Error).message}` };
      }
    },
  };
}

/** No SMS account connected: messages stay in the CRM. */
export const testSender: SmsSender = {
  test: true,
  async send({ customRef }) {
    return { ok: true, providerId: `test:${customRef}`, test: true };
  },
};

// ── Webhooks ──

/** Checks X-MM-Signature: lowercase hex HMAC-SHA256 of "{timestamp}.{raw body}". */
export function verifySignature(a: { secret: string; timestamp: string | null; signature: string | null; rawBody: string; now?: number }): boolean {
  if (!a.timestamp || !a.signature || !/^\d+$/.test(a.timestamp)) return false;
  const now = Math.floor((a.now ?? Date.now()) / 1000);
  if (Math.abs(now - Number(a.timestamp)) > SIGNATURE_TOLERANCE_S) return false;
  const want = createHmac('sha256', a.secret).update(`${a.timestamp}.${a.rawBody}`).digest();
  const got = Buffer.from(a.signature, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

export type InboundEvent = { kind: 'inbound' | 'unsubscribe'; from: string; to: string; text: string; receivedAt: Date; dedupeKey: string };
export type StatusEvent = { kind: 'status'; providerId: string; customRef: string | null; status: 'sent' | 'delivered' | 'failed'; at: Date };

function utc(s: unknown): Date {
  const d = new Date(`${String(s ?? '').replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

/** Reads a Mobile Message inbound or status webhook body. null = not something we understand. */
export function parseWebhook(body: unknown): InboundEvent | StatusEvent | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (typeof b.status === 'string' && typeof b.message_id === 'string') {
    if (!['sent', 'delivered', 'failed'].includes(b.status)) return null;
    return { kind: 'status', providerId: b.message_id, customRef: typeof b.custom_ref === 'string' && b.custom_ref ? b.custom_ref : null,
             status: b.status as StatusEvent['status'], at: utc(b.received_at) };
  }
  if (b.type === 'inbound' || b.type === 'unsubscribe') {
    const from = fromProviderNumber(String(b.sender ?? ''));
    if (!from) return null;
    const text = String(b.message ?? '').slice(0, 1600);
    const receivedAt = utc(b.received_at);
    const dedupeKey = `in:${createHmac('sha256', 'dedupe').update(`${from}|${b.received_at}|${b.type}|${text}`).digest('hex').slice(0, 32)}`;
    return { kind: b.type, from, to: String(b.to ?? ''), text, receivedAt, dedupeKey };
  }
  return null;
}

// ── Stored credentials ──

export async function loadSmsCredentials(db: Db): Promise<SmsCredentials | null> {
  const row = await db.one<{ credentials_enc: string | null; status: string }>(
    `SELECT credentials_enc, status FROM integrations WHERE type = 'mobile_message'`,
  );
  if (!row?.credentials_enc || row.status !== 'connected') return null;
  try {
    return JSON.parse(decrypt(row.credentials_enc)) as SmsCredentials;
  } catch {
    return null;
  }
}

/** The sender for this clinic: Mobile Message when connected, otherwise test mode. */
export async function senderFor(db: Db): Promise<SmsSender> {
  const creds = await loadSmsCredentials(db);
  return creds ? mobileMessageSender(creds) : testSender;
}

/** Saves (or replaces) the clinic's Mobile Message details. Returns the webhook token. */
export async function saveSmsCredentials(db: Db, clinicId: string, creds: SmsCredentials): Promise<string> {
  const row = await db.one<{ webhook_token: string }>(
    `INSERT INTO integrations (clinic_id, type, credentials_enc, status, webhook_token, last_error)
     VALUES ($1, 'mobile_message', $2, 'connected', $3, NULL)
     ON CONFLICT (clinic_id, type) DO UPDATE SET credentials_enc = EXCLUDED.credentials_enc, status = 'connected', last_error = NULL,
       webhook_token = coalesce(integrations.webhook_token, EXCLUDED.webhook_token)
     RETURNING webhook_token`,
    [clinicId, encrypt(JSON.stringify(creds)), randomToken(24).replace(/[^A-Za-z0-9]/g, '').slice(0, 32)],
  );
  return row!.webhook_token;
}

export async function disconnectSms(db: Db): Promise<void> {
  await db.query(`UPDATE integrations SET status = 'not_connected', credentials_enc = NULL WHERE type = 'mobile_message'`);
}

export function webhookUrls(token: string, base = process.env.APP_BASE_URL ?? ''): { inbound: string; status: string } {
  const root = `${base.replace(/\/$/, '')}/api/inbound/sms/${token}`;
  return { inbound: root, status: `${root}/status` };
}
