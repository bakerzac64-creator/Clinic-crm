import 'server-only';
import { withAuthDb } from '../db';

export type ReviewLink = {
  request_id: string; clinic_id: string; clinic_name: string; first_name: string;
  google_review_url: string | null; feedback_at: Date | null;
};

/** Looks up a review link. Any clinic, no sign-in; returns first name and clinic only. */
export async function findReviewLink(token: string): Promise<ReviewLink | null> {
  if (!/^[a-f0-9]{48}$/.test(token)) return null;
  return withAuthDb(null, (db) => db.one<ReviewLink>('SELECT * FROM review_request_by_token($1)', [token]));
}
