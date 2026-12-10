/**
 * The clinic's to-do list. One list for everything; "needs a reply" items
 * (someone waiting on a person: the AI handed over, a missed call, a voicemail)
 * sort to the top and feed the bell in the top bar.
 *
 * Each person has at most one open needs-a-reply item: a new hand-over for the
 * same person refreshes it instead of adding another, and a staff text reply
 * ticks it off, so nobody answers the same person twice.
 */
import type { Db } from './db';

export type TaskChannel = 'sms' | 'call' | 'phone_ai' | 'web' | 'fresha';

export const CHANNEL_LABELS: Record<TaskChannel, string> = {
  sms: 'Text',
  call: 'Missed call',
  phone_ai: 'Phone assistant',
  web: 'Website',
  fresha: 'Fresha message',
};

/** Adds (or refreshes) the person's needs-a-reply to-do. Returns its id. */
export async function raiseNeedsReply(db: Db, a: {
  clinicId: string; clientId: string | null; leadId?: string | null; title: string; channel: TaskChannel;
}): Promise<string> {
  const title = a.title.slice(0, 200);
  if (a.clientId) {
    const r = await db.one<{ id: string }>(
      `INSERT INTO tasks (clinic_id, title, client_id, lead_id, origin, kind, channel, due_at)
       VALUES ($1, $2, $3, $4, 'ai', 'needs_reply', $5, now())
       ON CONFLICT (client_id) WHERE kind = 'needs_reply' AND done_at IS NULL AND client_id IS NOT NULL
       DO UPDATE SET title = EXCLUDED.title, channel = EXCLUDED.channel, due_at = now(), updated_at = now(),
                     lead_id = coalesce(tasks.lead_id, EXCLUDED.lead_id)
       RETURNING id`,
      [a.clinicId, title, a.clientId, a.leadId ?? null, a.channel],
    );
    return r!.id;
  }
  const r = await db.one<{ id: string }>(
    `INSERT INTO tasks (clinic_id, title, origin, kind, channel, due_at) VALUES ($1, $2, 'ai', 'needs_reply', $3, now()) RETURNING id`,
    [a.clinicId, title, a.channel],
  );
  return r!.id;
}

/** A person at the clinic answered them: their needs-a-reply item is done. */
export async function closeNeedsReply(db: Db, clientId: string): Promise<number> {
  const r = await db.query(
    `UPDATE tasks SET done_at = now(), updated_at = now() WHERE client_id = $1 AND kind = 'needs_reply' AND done_at IS NULL RETURNING id`,
    [clientId],
  );
  return r.length;
}

export interface TaskRow {
  id: string;
  title: string;
  kind: 'general' | 'needs_reply';
  channel: TaskChannel | null;
  due_at: Date | null;
  created_at: Date;
  updated_at: Date;
  client_id: string | null;
  client_name: string | null;
}

/** Open to-dos, needs-a-reply first (oldest waiting first), then by due date. */
export async function loadOpenTasks(db: Db, opts: { needsReplyOnly?: boolean; limit?: number } = {}): Promise<TaskRow[]> {
  return db.query<TaskRow>(
    `SELECT t.id, t.title, t.kind, t.channel, t.due_at, t.created_at, t.updated_at, t.client_id,
            nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), '') AS client_name
     FROM tasks t LEFT JOIN clients c ON c.id = t.client_id
     WHERE t.done_at IS NULL AND ($1::boolean IS NOT TRUE OR t.kind = 'needs_reply')
     ORDER BY (t.kind = 'needs_reply') DESC,
              CASE WHEN t.kind = 'needs_reply' THEN t.updated_at END ASC,
              t.due_at ASC NULLS LAST, t.created_at
     LIMIT $2`,
    [opts.needsReplyOnly ?? false, opts.limit ?? 200],
  );
}

export async function countNeedsReply(db: Db): Promise<number> {
  const r = await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM tasks WHERE kind = 'needs_reply' AND done_at IS NULL`);
  return r?.n ?? 0;
}
