import 'server-only';
import { withAuthDb } from '../db';

/** Personal link → visit, clinic and page. No sign-in. */
export async function findVisit(token: string) {
  if (!/^[a-f0-9]{48}$/.test(token)) return null;
  return withAuthDb(null, (db) =>
    db.one<{ visit_id: string; clinic_id: string; session_page_id: string }>('SELECT * FROM session_visit_by_token($1)', [token]));
}

/** Page link → clinic and page. No sign-in. */
export async function findPage(key: string) {
  if (!/^[a-f0-9]{24}$/.test(key)) return null;
  return withAuthDb(null, (db) => db.one<{ session_page_id: string; clinic_id: string }>('SELECT * FROM session_page_by_key($1)', [key]));
}
