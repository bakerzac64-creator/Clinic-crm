import type { Db } from '../db';

/** Questions per person per hour. Each one is a paid API call. */
export const HOURLY_LIMIT = 40;

/** How many questions this person asked in the last hour, from the audit log. */
export async function questionsLastHour(db: Db, userId: string): Promise<number> {
  const r = await db.one<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_log WHERE action = 'assistant.asked' AND actor_user_id = $1 AND at > now() - interval '1 hour'`,
    [userId],
  );
  return r?.n ?? 0;
}
