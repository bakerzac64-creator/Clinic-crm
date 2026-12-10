/**
 * Sends approved automation messages when their time comes: texts through the
 * clinic's Mobile Message account, emails through Amazon SES (each in test
 * mode until connected). Never between 8 pm and 8 am clinic time, and each
 * message is checked once more (booking still on, not rebooked, not opted out)
 * right before it goes.
 *
 * Campaign texts and text-back conversations have their own senders.
 */
import type { Db } from '../db';
import { deliverEmail, type DeliverOutcome } from '../email/send';
import type { EmailSender } from '../email/sender';
import { deliver } from '../textback/engine';
import type { SmsSender } from '../textback/sms';
import { utcToZonedParts } from '../fresha/parse-utils';
import { QUIET_END_HOUR, QUIET_START_HOUR } from './rules';
import { stillNeeded } from './engine';

export interface DispatchDeps {
  withDb: <T>(fn: (db: Db) => Promise<T>) => Promise<T>;
  sms?: SmsSender;
  email?: EmailSender;
}

export interface DispatchSummary { sms: number; email: number; failed: number; stopped: number }

/** Messages due more than this long ago are dropped rather than sent late. */
export const STALE_HOURS = 48;

export async function sendDueMessages(deps: DispatchDeps, opts: { now?: Date; limit?: number } = {}): Promise<DispatchSummary> {
  const now = opts.now ?? new Date();
  const out: DispatchSummary = { sms: 0, email: 0, failed: 0, stopped: 0 };
  const due = await deps.withDb(async (db) => {
    const c = await db.one<{ timezone: string }>(`SELECT timezone FROM clinics WHERE id = app_clinic_id()`);
    if (!c) return [];
    const h = utcToZonedParts(now, c.timezone).h;
    if (h < QUIET_END_HOUR || h >= QUIET_START_HOUR) return [];
    const rows = await db.query<{ id: string; channel: 'sms' | 'email'; stale: boolean }>(
      `SELECT id, channel, scheduled_for < $1::timestamptz - make_interval(hours => ${STALE_HOURS}) AS stale
       FROM messages
       WHERE status = 'queued' AND direction = 'out' AND automation_run_id IS NOT NULL AND campaign_id IS NULL
         AND scheduled_for <= $1
       ORDER BY scheduled_for, created_at LIMIT $2`,
      [now, opts.limit ?? 200],
    );
    const send: { id: string; channel: 'sms' | 'email' }[] = [];
    for (const r of rows) {
      const reason = r.stale ? 'Too late to send (more than 2 days overdue)' : !(await stillNeeded(db, r.id, now)) ? 'No longer needed when it was due' : null;
      if (reason) {
        await db.query(`UPDATE messages SET status = 'rejected', error = $2 WHERE id = $1`, [r.id, reason]);
        await db.query(
          `UPDATE automation_runs SET status = 'skipped', skipped_reason = $2 WHERE id = (SELECT automation_run_id FROM messages WHERE id = $1)`,
          [r.id, reason],
        );
        out.stopped++;
      } else send.push(r);
    }
    return send;
  });
  for (const m of due) {
    if (m.channel === 'sms') {
      if (await deliver(m.id, { withDb: deps.withDb, ai: null, sender: deps.sms })) out.sms++;
      else out.failed++;
    } else {
      const r: DeliverOutcome = await deliverEmail(m.id, { withDb: deps.withDb, sender: deps.email });
      if (r === 'sent') out.email++;
      else if (r === 'blocked') out.stopped++;
      else if (r === 'failed') out.failed++;
    }
  }
  return out;
}
