/**
 * Unsubscribe links. The token carries the clinic and client ids, signed with
 * a key derived from APP_ENCRYPTION_KEY, so the link works without a login and
 * can't be forged to opt out somebody else. It never expires (Spam Act: the
 * opt-out must keep working).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { audit } from '../audit';
import type { Db } from '../db';

function signingKey(): Buffer {
  const k = Buffer.from(process.env.APP_ENCRYPTION_KEY ?? '', 'base64');
  if (k.length !== 32) throw new Error('APP_ENCRYPTION_KEY must be 32 bytes, base64-encoded');
  return createHmac('sha256', k).update('tendwise:unsubscribe:v1').digest();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuidBytes = (u: string) => Buffer.from(u.replace(/-/g, ''), 'hex');
const bytesUuid = (b: Buffer) => b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

export function unsubscribeToken(clinicId: string, clientId: string): string {
  if (!UUID.test(clinicId) || !UUID.test(clientId)) throw new Error('bad id');
  const ids = Buffer.concat([uuidBytes(clinicId), uuidBytes(clientId)]);
  const sig = createHmac('sha256', signingKey()).update(ids).digest().subarray(0, 16);
  return `${ids.toString('base64url')}.${sig.toString('base64url')}`;
}

export function readUnsubscribeToken(token: string): { clinicId: string; clientId: string } | null {
  const m = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{22})$/.exec(token ?? '');
  if (!m) return null;
  const ids = Buffer.from(m[1], 'base64url');
  const sig = Buffer.from(m[2], 'base64url');
  if (ids.length !== 32 || sig.length !== 16) return null;
  const want = createHmac('sha256', signingKey()).update(ids).digest().subarray(0, 16);
  if (!timingSafeEqual(sig, want)) return null;
  return { clinicId: bytesUuid(ids.subarray(0, 16)), clientId: bytesUuid(ids.subarray(16)) };
}

export function preferencesUrl(token: string, base = process.env.APP_BASE_URL ?? ''): string {
  return `${base.replace(/\/$/, '')}/u/${token}`;
}

export function oneClickUrl(token: string, base = process.env.APP_BASE_URL ?? ''): string {
  return `${base.replace(/\/$/, '')}/api/unsubscribe/${token}`;
}

export type OptOutScope = 'marketing' | 'all';

/**
 * Records an email opt-out (offers only, or every email) and stops any email to
 * them that is still waiting to go. Runs in the clinic's tenant transaction.
 */
export async function recordEmailOptOut(
  db: Db, a: { clinicId: string; clientId: string; scope: OptOutScope; via: 'unsubscribe_link' | 'email_complaint' | 'staff'; userId?: string | null },
): Promise<boolean> {
  const client = await db.one<{ id: string }>(`SELECT id FROM clients WHERE id = $1`, [a.clientId]);
  if (!client) return false;
  const purposes = a.scope === 'all' ? ['marketing', 'transactional'] : ['marketing'];
  const wording = a.via === 'email_complaint' ? 'Marked an email as spam' : a.scope === 'all' ? 'Stop all emails' : 'Unsubscribe from offers and news';
  for (const purpose of purposes) {
    await db.query(
      `INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at, withdrawn_at)
       VALUES ($1, $2, 'email', $3, 'withdrawn', $4, $5, clock_timestamp(), clock_timestamp())`,
      [a.clinicId, a.clientId, purpose, wording, a.via],
    );
  }
  await db.query(
    `UPDATE messages SET status = 'rejected', error = 'Unsubscribed from email'
     WHERE client_id = $1 AND channel = 'email' AND direction = 'out' AND status IN ('pending_approval','queued')
       AND ($2 OR purpose = 'marketing')`,
    [a.clientId, a.scope === 'all'],
  );
  await audit(db, {
    clinicId: a.clinicId, userId: a.userId ?? null, actorKind: a.userId ? 'user' : 'system',
    action: 'email.opted_out', entity: 'client', entityId: a.clientId, detail: { scope: a.scope, via: a.via },
  });
  return true;
}

/** Undo from the same page ("I changed my mind"): a fresh yes for offers only. */
export async function recordEmailOptIn(db: Db, a: { clinicId: string; clientId: string }): Promise<void> {
  for (const purpose of ['transactional', 'marketing']) {
    await db.query(
      `INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at)
       VALUES ($1, $2, 'email', $3, 'granted', 'Resubscribed from the unsubscribe page', 'unsubscribe_link', clock_timestamp())`,
      [a.clinicId, a.clientId, purpose],
    );
  }
  await audit(db, { clinicId: a.clinicId, userId: null, actorKind: 'system', action: 'email.opted_in', entity: 'client', entityId: a.clientId });
}

/** Latest email consent per purpose, for the preferences page. */
export async function emailChoices(db: Db, clientId: string): Promise<{ marketing: boolean; all: boolean }> {
  const r = await db.one<{ m: string | null; t: string | null }>(
    `SELECT (SELECT status FROM consents WHERE client_id = $1 AND channel = 'email' AND purpose = 'marketing' ORDER BY captured_at DESC, created_at DESC LIMIT 1) AS m,
            (SELECT status FROM consents WHERE client_id = $1 AND channel = 'email' AND purpose = 'transactional' ORDER BY captured_at DESC, created_at DESC LIMIT 1) AS t`,
    [clientId],
  );
  return { marketing: r?.m === 'withdrawn', all: r?.t === 'withdrawn' };
}
