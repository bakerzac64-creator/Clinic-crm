'use server';

import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { randomToken, sha256 } from '@/lib/crypto';
import type { Db } from '@/lib/db';
import { normalizeEmail } from '@/lib/phone';
import { clinicEmailIdentity } from '@/lib/email/send';
import { sendStaffEmail } from '@/lib/email/system';
import {
  OVERRIDABLE, ROLES, ROLE_LABELS, overridesFor, wouldLeaveNoOwner, type Permission, type Role,
} from '@/lib/permissions';

const INVITE_DAYS = 7;

function asRole(v: FormDataEntryValue | null): Role | null {
  return (ROLES as readonly string[]).includes(String(v)) ? (v as Role) : null;
}

async function members(db: Db, clinicId: string) {
  return db.query<{ user_id: string; role: Role; status: string }>(
    'SELECT user_id, role, status FROM memberships WHERE clinic_id = $1',
    [clinicId],
  );
}

/** Creates an invite and returns the one-time link (only its hash is stored). */
export async function inviteStaffAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('staff.manage');
  const email = normalizeEmail(String(form.get('email') ?? ''));
  const role = asRole(form.get('role'));
  if (!email) return { error: 'Enter a valid email address.' };
  if (!role) return { error: 'Choose a role.' };
  const token = randomToken();
  const { ip } = await requestMeta();
  const res = await tenantDb(s, async (db) => {
    const already = await db.one(
      `SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.clinic_id = $1 AND lower(u.email) = $2`,
      [s.clinic.id, email],
    );
    if (already) return 'member';
    // A new invite replaces any open one for the same address.
    await db.query(
      `UPDATE invites SET revoked_at = now()
       WHERE clinic_id = $1 AND lower(email) = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [s.clinic.id, email],
    );
    const inv = await db.one<{ id: string }>(
      `INSERT INTO invites (clinic_id, email, role, token_hash, invited_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6)) RETURNING id`,
      [s.clinic.id, email, role, sha256(token), s.user.id, INVITE_DAYS],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'staff.invited', entity: 'invite', entityId: inv!.id, detail: { email, role }, ip });
    return 'ok';
  });
  if (res === 'member') return { error: 'That person already has a login for this clinic.' };
  revalidatePath('/settings/staff');
  const link = `${process.env.APP_BASE_URL ?? ''}/invite/${token}`;
  const mailed = await tenantDb(s, async (db) => {
    const who = await clinicEmailIdentity(db);
    return sendStaffEmail(db, {
      clinicId: s.clinic.id, to: email, fromName: who.clinicName, replyTo: s.user.email, kind: 'invite',
      subject: `${s.user.name} invited you to ${who.clinicName}’s CRM`,
      body: `Hi,\n\n${s.user.name} has invited you to join ${who.clinicName} on Tendwise as ${ROLE_LABELS[role]}.\n\nSet up your login here (the link works once and expires in ${INVITE_DAYS} days):\n${link}\n\nIf you weren’t expecting this, you can ignore this email.`,
    });
  }).catch(() => ({ ok: false as const, error: 'error' }));
  const sentForReal = mailed.ok && !mailed.test;
  return {
    ok: sentForReal
      ? `Invite emailed to ${email} as ${ROLE_LABELS[role]}. You can also send them this link yourself (it works once and expires in ${INVITE_DAYS} days):\n${link}`
      : `Invite created for ${email} as ${ROLE_LABELS[role]}. Send them this link (it works once and expires in ${INVITE_DAYS} days):\n${link}`,
  };
}

export async function revokeInviteAction(form: FormData) {
  const s = await requireClinicUser('staff.manage');
  const id = String(form.get('invite_id') ?? '');
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const r = await db.one<{ email: string }>(
      `UPDATE invites SET revoked_at = now() WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING email`,
      [id],
    );
    if (r) await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'staff.invite_revoked', entity: 'invite', entityId: id, detail: { email: r.email }, ip });
  });
  revalidatePath('/settings/staff');
}

/** Role and permission toggles for one member. */
export async function updateMemberAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('staff.manage');
  const userId = String(form.get('user_id') ?? '');
  const role = asRole(form.get('role'));
  if (!role) return { error: 'Choose a role.' };
  if (userId === s.user.id) return { error: 'You can’t change your own role or permissions. Ask another owner.' };
  const ticked = OVERRIDABLE.filter((p) => form.get(`perm:${p}`) === 'on') as Permission[];
  const { ip } = await requestMeta();
  const res = await tenantDb(s, async (db) => {
    const all = await members(db, s.clinic.id);
    const cur = await db.one<{ role: Role; permission_overrides: Record<string, boolean> }>(
      'SELECT role, permission_overrides FROM memberships WHERE clinic_id = $1 AND user_id = $2',
      [s.clinic.id, userId],
    );
    if (!cur) return 'missing';
    // A role change starts from the new role's defaults; switches are set afterwards.
    const overrides = cur.role === role ? overridesFor(role, ticked) : {};
    if (wouldLeaveNoOwner(all, { userId, role })) return 'last_owner';
    await db.query(
      'UPDATE memberships SET role = $3, permission_overrides = $4 WHERE clinic_id = $1 AND user_id = $2',
      [s.clinic.id, userId, role, overrides],
    );
    if (cur.role !== role) {
      await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'staff.role_changed', entity: 'user', entityId: userId, detail: { from: cur.role, to: role }, ip });
    }
    if (JSON.stringify(cur.permission_overrides) !== JSON.stringify(overrides)) {
      await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'permission.changed', entity: 'user', entityId: userId, detail: { overrides }, ip });
    }
    return cur.role !== role ? 'role' : 'ok';
  });
  if (res === 'missing') return { error: 'That person is no longer on this clinic’s staff.' };
  if (res === 'last_owner') return { error: 'The clinic needs at least one active owner.' };
  revalidatePath('/settings/staff');
  return { ok: res === 'role' ? 'Role changed. Their switches are reset to that role’s defaults; reload to adjust them.' : 'Saved. It applies from their next click.' };
}

/** Disable, re-enable or remove a member. Disabling or removing signs them out of this clinic. */
export async function setMemberStatusAction(form: FormData) {
  const s = await requireClinicUser('staff.manage');
  const userId = String(form.get('user_id') ?? '');
  const op = String(form.get('op') ?? '');
  if (userId === s.user.id || !['disable', 'enable', 'remove'].includes(op)) return;
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const all = await members(db, s.clinic.id);
    if (!all.some((m) => m.user_id === userId)) return;
    if (op !== 'enable' && wouldLeaveNoOwner(all, { userId, status: 'disabled', removed: op === 'remove' })) return;
    if (op === 'remove') {
      await db.query('DELETE FROM memberships WHERE clinic_id = $1 AND user_id = $2', [s.clinic.id, userId]);
    } else {
      await db.query('UPDATE memberships SET status = $3 WHERE clinic_id = $1 AND user_id = $2', [
        s.clinic.id, userId, op === 'disable' ? 'disabled' : 'active',
      ]);
    }
    if (op !== 'enable') {
      await db.query(
        'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND active_clinic_id = $2 AND revoked_at IS NULL',
        [userId, s.clinic.id],
      );
    }
    const action = op === 'remove' ? 'staff.removed' : op === 'disable' ? 'staff.disabled' : 'staff.enabled';
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action, entity: 'user', entityId: userId, ip });
  });
  revalidatePath('/settings/staff');
}
