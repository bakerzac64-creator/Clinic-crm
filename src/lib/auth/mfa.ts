import 'server-only';
import { encrypt } from '../crypto';
import { withAuthDb } from '../db';

/** Stores a fresh, not-yet-enabled authenticator secret for the setup screen. */
export async function savePendingTotpSecret(userId: string, secret: string) {
  await withAuthDb(userId, (db) =>
    db.query('UPDATE users SET mfa_secret_enc = $2 WHERE id = $1 AND mfa_enabled = false', [userId, encrypt(secret)]),
  );
}
