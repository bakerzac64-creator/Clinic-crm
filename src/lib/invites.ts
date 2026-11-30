import 'server-only';
import { sha256 } from './crypto';
import { withAuthDb } from './db';
import type { Role } from './permissions';

export const MIN_PASSWORD = 10;

export type Invite = { invite_id: string; clinic_id: string; clinic_name: string; email: string; role: Role; expires_at: Date };

/** Looks up an open invite by the token in its link. Any clinic, no session needed. */
export async function findInvite(token: string): Promise<Invite | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  return withAuthDb(null, (db) => db.one<Invite>('SELECT * FROM invite_by_token($1)', [sha256(token)]));
}

