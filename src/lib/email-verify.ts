/**
 * Confirming a self-serve signup's email address. The welcome email carries a
 * one-time link (/verify-email/<token>, 3 days; only its hash is stored). Until
 * it's used, the owner can sign in but every clinic screen sends them to
 * /verify-email. When email sending isn't connected (test mode, the demo) there
 * is no way to deliver a link, so the address counts as confirmed straight away.
 */
import type { Db } from './db';
import { randomToken, sha256 } from './crypto';

export const VERIFY_DAYS = 3;
/** Seconds before "Send it again" works again. */
export const RESEND_AFTER_S = 60;

export const verifyUrl = (baseUrl: string, token: string) => `${baseUrl.replace(/\/$/, '')}/verify-email/${token}`;

/** Makes (or replaces) the user's confirmation link. Returns the raw token for the email. */
export async function createVerification(db: Db, userId: string): Promise<string> {
  const token = randomToken();
  await db.query(
    `INSERT INTO email_verifications (user_id, token_hash, expires_at, sent_at)
     VALUES ($1, $2, now() + make_interval(days => $3), now())
     ON CONFLICT (user_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at, sent_at = now()`,
    [userId, sha256(token), VERIFY_DAYS],
  );
  return token;
}

export async function markVerified(db: Db, userId: string) {
  await db.query('UPDATE users SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1', [userId]);
  await db.query('DELETE FROM email_verifications WHERE user_id = $1', [userId]);
}

/** Uses a confirmation link. Returns the user it confirmed, or null if it's unknown or expired. */
export async function useVerificationToken(db: Db, token: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const r = await db.one<{ user_id: string }>(
    `SELECT user_id FROM email_verifications WHERE token_hash = $1 AND expires_at > now()`, [sha256(token)],
  );
  if (!r) return null;
  await markVerified(db, r.user_id);
  return r.user_id;
}

/** Whether "send it again" is allowed yet (one a minute). */
export async function canResend(db: Db, userId: string): Promise<boolean> {
  const r = await db.one<{ ok: boolean }>(
    `SELECT sent_at < now() - make_interval(secs => $2) AS ok FROM email_verifications WHERE user_id = $1`, [userId, RESEND_AFTER_S],
  );
  return r?.ok ?? true;
}
