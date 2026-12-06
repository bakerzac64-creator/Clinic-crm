/**
 * Shared handling for Mobile Message webhooks: clinic lookup by the secret
 * token in the URL, optional signature check, body parsing.
 */
import { pool, withTenant } from '../db';
import { loadSmsCredentials, parseWebhook, verifySignature, type InboundEvent, type StatusEvent } from './sms';

export type WebhookRequest = { token: string; rawBody: string; timestamp: string | null; signature: string | null };

export type Verified =
  | { ok: true; clinicId: string; event: InboundEvent | StatusEvent | null }
  | { ok: false; status: 401 | 404 | 413; error: string };

export async function verifyWebhook(req: WebhookRequest): Promise<Verified> {
  if (!/^[A-Za-z0-9]{16,64}$/.test(req.token)) return { ok: false, status: 404, error: 'not found' };
  if (req.rawBody.length > 100_000) return { ok: false, status: 413, error: 'too large' };
  // SECURITY DEFINER lookup: the app role can't read other clinics' rows.
  const r = await pool().query<{ id: string | null }>('SELECT clinic_id_for_sms_webhook($1) AS id', [req.token]);
  const clinicId = r.rows[0]?.id;
  if (!clinicId) return { ok: false, status: 404, error: 'not found' };
  const creds = await withTenant({ clinicId, userId: null }, (db) => loadSmsCredentials(db));
  // Once the clinic has saved a signing secret, unsigned or wrongly signed calls are refused.
  if (creds?.signingSecret && !verifySignature({ secret: creds.signingSecret, timestamp: req.timestamp, signature: req.signature, rawBody: req.rawBody })) {
    return { ok: false, status: 401, error: 'bad signature' };
  }
  let body: unknown = null;
  try { body = JSON.parse(req.rawBody); } catch { /* not JSON */ }
  return { ok: true, clinicId, event: parseWebhook(body) };
}

/** Delivery receipts: sent → delivered / failed. */
export async function applyStatus(clinicId: string, ev: StatusEvent): Promise<void> {
  await withTenant({ clinicId, userId: null }, async (db) => {
    const rank = { sent: 1, delivered: 2, failed: 2 } as const;
    await db.query(
      `UPDATE messages SET status = CASE WHEN status IN ('delivered','failed') AND $3 < 2 THEN status ELSE $2 END,
              delivered_at = CASE WHEN $2 = 'delivered' THEN $4 ELSE delivered_at END,
              error = CASE WHEN $2 = 'failed' THEN 'The phone network couldn’t deliver this text.' ELSE error END
       WHERE direction = 'out' AND (provider_id = $1 OR id::text = $5)`,
      [ev.providerId, ev.status, rank[ev.status], ev.at, ev.customRef ?? ''],
    );
  });
}
