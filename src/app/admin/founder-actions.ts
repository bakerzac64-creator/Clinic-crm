'use server';

import { revalidatePath } from 'next/cache';
import { requirePlatformAdmin } from '@/lib/auth/session';
import { isCycle, isPlanKey, planName } from '@/lib/billing/plans';
import { withPlatform, type Db } from '@/lib/db';

/**
 * Founder console writes. All run as crm_platform, which can touch only
 * founder_notes, founder_tasks and subscriptions: never client data.
 * Plan changes leave an automatic note so the clinic's history shows them.
 */
const UUID = /^[0-9a-f-]{36}$/i;
const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();

async function note(db: Db, clinicId: string, userId: string, body: string, kind = 'note') {
  await db.query('INSERT INTO founder_notes (clinic_id, kind, body, created_by) VALUES ($1, $2, $3, $4)', [clinicId, kind, body.slice(0, 2000), userId]);
}

export async function addNoteAction(form: FormData) {
  const s = await requirePlatformAdmin();
  const clinicId = str(form, 'clinic_id');
  const body = str(form, 'body');
  const kind = ['note', 'call', 'email', 'meeting'].includes(str(form, 'kind')) ? str(form, 'kind') : 'note';
  if (!UUID.test(clinicId) || !body) return;
  await withPlatform((db) => note(db, clinicId, s.user.id, body, kind), s.user.id);
  revalidatePath(`/admin/clinics/${clinicId}`);
  revalidatePath('/admin');
}

/** One-tap "Called them" from the to-do list. */
export async function markContactedAction(form: FormData) {
  const s = await requirePlatformAdmin();
  const clinicId = str(form, 'clinic_id');
  if (!UUID.test(clinicId)) return;
  await withPlatform((db) => note(db, clinicId, s.user.id, str(form, 'body') || 'Called the owner.', 'call'), s.user.id);
  revalidatePath('/admin');
  revalidatePath(`/admin/clinics/${clinicId}`);
}

export async function addTaskAction(form: FormData) {
  const s = await requirePlatformAdmin();
  const clinicId = str(form, 'clinic_id');
  const title = str(form, 'title').slice(0, 200);
  const due = str(form, 'due_on');
  if (!title) return;
  await withPlatform((db) => db.query(
    'INSERT INTO founder_tasks (clinic_id, title, due_on, created_by) VALUES ($1, $2, $3, $4)',
    [UUID.test(clinicId) ? clinicId : null, title, /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : null, s.user.id],
  ), s.user.id);
  revalidatePath('/admin');
  if (UUID.test(clinicId)) revalidatePath(`/admin/clinics/${clinicId}`);
}

export async function completeTaskAction(form: FormData) {
  const s = await requirePlatformAdmin();
  const id = str(form, 'task_id');
  if (!UUID.test(id)) return;
  const undo = str(form, 'undo') === '1';
  await withPlatform((db) => db.query(`UPDATE founder_tasks SET done_at = ${undo ? 'NULL' : 'now()'} WHERE id = $1`, [id]), s.user.id);
  revalidatePath('/admin', 'layout');
}

/** Extend trial, change plan/cycle, mark paying / comped / cancelled, card on file. */
export async function updateSubscriptionAction(form: FormData) {
  const s = await requirePlatformAdmin();
  const clinicId = str(form, 'clinic_id');
  if (!UUID.test(clinicId)) return;
  const op = str(form, 'op');
  await withPlatform(async (db) => {
    const sub = await db.one<{ tier: string; billing_cycle: string; status: string }>('SELECT tier, billing_cycle, status FROM subscriptions WHERE clinic_id = $1', [clinicId]);
    if (!sub) {
      await db.query(`INSERT INTO subscriptions (clinic_id, tier, billing_cycle, price_cents, status) VALUES ($1, 'growth', 'monthly', plan_price_cents('growth','monthly'), 'trialing')`, [clinicId]);
    }
    if (op === 'extend') {
      const days = Math.min(90, Math.max(1, Number(str(form, 'days')) || 7));
      await db.query(
        `UPDATE subscriptions SET status = 'trialing', trial_ends_at = greatest(coalesce(trial_ends_at, now()), now()) + make_interval(days => $2) WHERE clinic_id = $1`,
        [clinicId, days],
      );
      await note(db, clinicId, s.user.id, `Free trial extended by ${days} days.`);
    } else if (op === 'plan') {
      const tier = str(form, 'tier');
      const cycle = str(form, 'cycle');
      if (!isPlanKey(tier) || !isCycle(cycle)) return;
      await db.query(`UPDATE subscriptions SET tier = $2, billing_cycle = $3, price_cents = plan_price_cents($2, $3) WHERE clinic_id = $1`, [clinicId, tier, cycle]);
      await note(db, clinicId, s.user.id, `Plan set to ${planName(tier)}, ${cycle}.`);
    } else if (op === 'active') {
      await db.query(`UPDATE subscriptions SET status = 'active', paid_since = coalesce(paid_since, now()), cancelled_at = NULL, cancel_reason = NULL,
                        price_cents = CASE WHEN price_cents = 0 THEN plan_price_cents(tier, billing_cycle) ELSE price_cents END WHERE clinic_id = $1`, [clinicId]);
      await note(db, clinicId, s.user.id, 'Marked as paying.');
    } else if (op === 'comped') {
      await db.query(`UPDATE subscriptions SET status = 'comped', price_cents = 0 WHERE clinic_id = $1`, [clinicId]);
      await note(db, clinicId, s.user.id, 'Marked as free (comped).');
    } else if (op === 'cancel') {
      const reason = str(form, 'reason').slice(0, 300) || 'No reason given';
      await db.query(`UPDATE subscriptions SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2 WHERE clinic_id = $1`, [clinicId, reason]);
      await note(db, clinicId, s.user.id, `Cancelled: ${reason}`);
    } else if (op === 'card') {
      const on = str(form, 'on') === '1';
      await db.query('UPDATE subscriptions SET card_on_file = $2 WHERE clinic_id = $1', [clinicId, on]);
      await note(db, clinicId, s.user.id, on ? 'Card on file.' : 'Card removed.');
    }
  }, s.user.id);
  revalidatePath(`/admin/clinics/${clinicId}`);
  revalidatePath('/admin');
}

/** Reopens a closed clinic before its data is deleted (the owner changed their mind). */
export async function reopenClinicAction(form: FormData) {
  const s = await requirePlatformAdmin();
  const clinicId = str(form, 'clinic_id');
  if (!UUID.test(clinicId)) return;
  await withPlatform(async (db) => {
    const due = await db.one(`SELECT 1 FROM clinics WHERE id = $1 AND status = 'closed' AND delete_after > now()`, [clinicId]);
    if (!due) return;
    await db.query(
      `UPDATE clinics SET status = 'active', delete_after = NULL WHERE id = $1 AND status = 'closed'`,
      [clinicId],
    );
    await note(db, clinicId, s.user.id, 'Reopened the clinic after it was closed.');
  }, s.user.id);
  revalidatePath('/admin');
}
