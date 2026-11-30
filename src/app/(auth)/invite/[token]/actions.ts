'use server';

import { redirect } from 'next/navigation';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { createSession, getSession, requestMeta } from '@/lib/auth/session';
import { hashPassword } from '@/lib/crypto';
import { withTenant, type Db } from '@/lib/db';
import { findInvite, MIN_PASSWORD, type Invite } from '@/lib/invites';
import { MFA_REQUIRED_ROLES } from '@/lib/permissions';

/** Marks the invite used and adds the membership, inside the clinic's context. */
async function join(db: Db, inv: Invite, userId: string, ip: string | null) {
  const claimed = await db.one(
    `UPDATE invites SET accepted_at = now(), accepted_by = $2
     WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING id`,
    [inv.invite_id, userId],
  );
  if (!claimed) return false;
  await db.query(
    `INSERT INTO memberships (clinic_id, user_id, role, permission_overrides, status)
     SELECT clinic_id, $2, role, permission_overrides, 'active' FROM invites WHERE id = $1
     ON CONFLICT (clinic_id, user_id) DO UPDATE SET role = EXCLUDED.role,
       permission_overrides = EXCLUDED.permission_overrides, status = 'active'`,
    [inv.invite_id, userId],
  );
  await audit(db, { clinicId: inv.clinic_id, userId, action: 'staff.joined', entity: 'invite', entityId: inv.invite_id, detail: { role: inv.role }, ip });
  return true;
}

const gone = { error: 'This invite has expired or was already used. Ask the clinic owner for a new link.' };

/** New person: choose a name and password, join, and sign in. */
export async function acceptAsNewUserAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const token = String(form.get('token') ?? '');
  const name = String(form.get('name') ?? '').trim();
  const password = String(form.get('password') ?? '');
  const confirm = String(form.get('confirm') ?? '');
  if (!name) return { error: 'Enter your name.' };
  if (password.length < MIN_PASSWORD) return { error: `Use at least ${MIN_PASSWORD} characters for your password.` };
  if (password !== confirm) return { error: 'The two passwords don’t match.' };

  const inv = await findInvite(token);
  if (!inv) return gone;
  const hash = await hashPassword(password);
  const { ip } = await requestMeta();
  const res = await withTenant({ clinicId: inv.clinic_id, userId: null }, async (db) => {
    const exists = await db.one('SELECT 1 FROM users WHERE lower(email) = lower($1)', [inv.email]);
    if (exists) return 'exists';
    const u = await db.one<{ id: string }>(
      'INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id',
      [inv.email, name, hash],
    );
    await db.query("SELECT set_config('app.user_id', $1, true)", [u!.id]);
    if (!(await join(db, inv, u!.id, ip))) throw new Error('invite_gone');
    const tokenHash = await createSession(db, u!.id, true);
    await db.query('UPDATE sessions SET active_clinic_id = $1 WHERE token_hash = $2', [inv.clinic_id, tokenHash]);
    await audit(db, { clinicId: inv.clinic_id, userId: u!.id, action: 'auth.login', detail: { stage: 'invite' }, ip });
    return 'ok';
  }).catch((e) => (e instanceof Error && e.message === 'invite_gone' ? 'gone' : Promise.reject(e)));

  if (res === 'gone') return gone;
  if (res === 'exists') return { error: 'You already have a login. Sign in first, then open this link again.', link: { href: `/login?next=/invite/${token}`, label: 'Sign in' } };
  redirect(MFA_REQUIRED_ROLES.includes(inv.role) ? '/setup-2fa' : '/');
}

/** Signed-in person whose email matches the invite: join and switch to the clinic. */
export async function acceptAsSignedInAction(form: FormData) {
  const token = String(form.get('token') ?? '');
  const s = await getSession();
  if (!s) redirect(`/login?next=/invite/${token}`);
  if (s.user.mfa_enabled && !s.mfaPassed) redirect('/login/2fa');
  const inv = await findInvite(token);
  if (!inv || inv.email.toLowerCase() !== s.user.email.toLowerCase()) redirect(`/invite/${token}`);
  const { ip } = await requestMeta();
  await withTenant({ clinicId: inv.clinic_id, userId: s.user.id }, async (db) => {
    if (await join(db, inv, s.user.id, ip)) {
      await db.query('UPDATE sessions SET active_clinic_id = $1 WHERE id = $2', [inv.clinic_id, s.sessionId]);
    }
  });
  redirect(!s.user.mfa_enabled && MFA_REQUIRED_ROLES.includes(inv.role) ? '/setup-2fa' : '/');
}
