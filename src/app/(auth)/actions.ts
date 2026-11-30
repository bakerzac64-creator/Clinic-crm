'use server';

import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { decrypt, verifyPassword } from '@/lib/crypto';
import { withAuthDb, withTenant } from '@/lib/db';
import {
  clearSessionCookie,
  createSession,
  currentTokenHash,
  getSession,
  requestMeta,
} from '@/lib/auth/session';
import { verifyTotp } from '@/lib/auth/totp';
import { MFA_REQUIRED_ROLES } from '@/lib/permissions';

export type FormState = { error?: string } | undefined;

const MAX_FAILED = 5;

/** Only invite links may be passed through sign-in as a return address. */
function safeNext(v: FormDataEntryValue | null): string | null {
  const s = String(v ?? '');
  return /^\/invite\/[A-Za-z0-9_-]{20,100}$/.test(s) ? s : null;
}
const LOCK_MINUTES = 15;

type UserRow = {
  id: string; password_hash: string | null; mfa_enabled: boolean; mfa_secret_enc: string | null;
  failed_logins: number; locked_until: Date | null; is_platform_admin: boolean;
};

async function registerFailure(userId: string, action: 'auth.login_failed' | 'auth.mfa_failed') {
  const { ip } = await requestMeta();
  await withAuthDb(userId, async (db) => {
    const r = await db.one<{ failed_logins: number }>(
      `UPDATE users SET failed_logins = failed_logins + 1,
         locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END
       WHERE id = $1 RETURNING failed_logins`,
      [userId, MAX_FAILED, LOCK_MINUTES],
    );
    await audit(db, { clinicId: null, userId, action, ip });
    if (r && r.failed_logins >= MAX_FAILED) await audit(db, { clinicId: null, userId, action: 'auth.locked', ip });
  });
}

export async function loginAction(_prev: FormState, form: FormData): Promise<FormState> {
  const email = String(form.get('email') ?? '').trim();
  const password = String(form.get('password') ?? '');
  if (!email || !password) return { error: 'Enter your email and password.' };

  const user = await withAuthDb(null, (db) =>
    db.one<UserRow>(
      `SELECT id, password_hash, mfa_enabled, mfa_secret_enc, failed_logins, locked_until, is_platform_admin
       FROM users WHERE lower(email) = lower($1)`,
      [email],
    ),
  );
  const generic = { error: 'That email and password don’t match.' };
  if (!user) {
    await verifyPassword(password, null); // keep timing similar
    return generic;
  }
  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    return { error: `Too many attempts. Try again in ${LOCK_MINUTES} minutes.` };
  }
  if (!(await verifyPassword(password, user.password_hash))) {
    await registerFailure(user.id, 'auth.login_failed');
    return generic;
  }

  const { ip } = await requestMeta();
  const mustSetUpMfa = await withAuthDb(user.id, async (db) => {
    await db.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [user.id]);
    const tokenHash = await createSession(db, user.id, !user.mfa_enabled);
    await audit(db, { clinicId: null, userId: user.id, action: 'auth.login', detail: { stage: 'password' }, ip });
    // Pick the clinic automatically when the user belongs to exactly one.
    const ms = await db.query<{ clinic_id: string; role: string }>(
      `SELECT clinic_id, role FROM memberships WHERE user_id = $1 AND status = 'active'`,
      [user.id],
    );
    if (ms.length === 1) {
      await db.query('UPDATE sessions SET active_clinic_id = $1 WHERE token_hash = $2', [ms[0].clinic_id, tokenHash]);
    }
    return !user.mfa_enabled && (user.is_platform_admin || ms.some((m) => (MFA_REQUIRED_ROLES as string[]).includes(m.role)));
  });

  // Go straight to the next step so the address bar matches the screen.
  const next = safeNext(form.get('next'));
  if (user.mfa_enabled) redirect(next ? `/login/2fa?next=${next}` : '/login/2fa');
  redirect(next ?? (mustSetUpMfa ? '/setup-2fa' : '/'));
}

export async function verify2faAction(_prev: FormState, form: FormData): Promise<FormState> {
  const s = await getSession();
  if (!s) redirect('/login');
  const code = String(form.get('code') ?? '');

  const user = await withAuthDb(s.user.id, (db) =>
    db.one<UserRow>('SELECT id, password_hash, mfa_enabled, mfa_secret_enc, failed_logins, locked_until, is_platform_admin FROM users WHERE id = $1', [s.user.id]),
  );
  if (!user?.mfa_enabled || !user.mfa_secret_enc) redirect('/');
  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    return { error: `Too many attempts. Try again in ${LOCK_MINUTES} minutes.` };
  }
  if (!verifyTotp(code, decrypt(user.mfa_secret_enc))) {
    await registerFailure(user.id, 'auth.mfa_failed');
    return { error: 'That code didn’t work. Check your authenticator app and try again.' };
  }
  const { ip } = await requestMeta();
  await withAuthDb(user.id, async (db) => {
    await db.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [user.id]);
    await db.query('UPDATE sessions SET mfa_passed = true WHERE id = $1', [s.sessionId]);
    await audit(db, { clinicId: null, userId: user.id, action: 'auth.login', detail: { stage: '2fa' }, ip });
  });
  redirect(safeNext(form.get('next')) ?? '/');
}

/** Confirms the pending authenticator secret and turns 2FA on. */
export async function enable2faAction(_prev: FormState, form: FormData): Promise<FormState> {
  const s = await getSession();
  if (!s) redirect('/login');
  if (s.user.mfa_enabled && !s.mfaPassed) redirect('/login/2fa');
  const code = String(form.get('code') ?? '');
  const row = await withAuthDb(s.user.id, (db) =>
    db.one<{ mfa_secret_enc: string | null }>('SELECT mfa_secret_enc FROM users WHERE id = $1', [s.user.id]),
  );
  if (!row?.mfa_secret_enc) return { error: 'Reload the page to get a new code.' };
  if (!verifyTotp(code, decrypt(row.mfa_secret_enc))) {
    return { error: 'That code didn’t match. Make sure you scanned the latest QR code.' };
  }
  const { ip } = await requestMeta();
  await withTenant({ clinicId: s.clinic?.id ?? null, userId: s.user.id }, async (db) => {
    await db.query('UPDATE users SET mfa_enabled = true WHERE id = $1', [s.user.id]);
    await db.query('UPDATE sessions SET mfa_passed = true WHERE id = $1', [s.sessionId]);
    await audit(db, { clinicId: s.clinic?.id ?? null, userId: s.user.id, action: 'auth.mfa_enabled', ip });
  });
  redirect('/');
}

export async function selectClinicAction(form: FormData) {
  const s = await getSession();
  if (!s) redirect('/login');
  if (s.user.mfa_enabled && !s.mfaPassed) redirect('/login/2fa');
  const clinicId = String(form.get('clinic_id') ?? '');
  const { ip } = await requestMeta();
  const ok = await withTenant({ clinicId, userId: s.user.id }, async (db) => {
    const m = await db.one(
      `SELECT 1 FROM memberships WHERE user_id = $1 AND clinic_id = $2 AND status = 'active'`,
      [s.user.id, clinicId],
    );
    if (!m) return false;
    await db.query('UPDATE sessions SET active_clinic_id = $1 WHERE id = $2', [clinicId, s.sessionId]);
    await audit(db, { clinicId, userId: s.user.id, action: 'clinic.switched', ip });
    return true;
  });
  redirect(ok ? '/' : '/select-clinic');
}

export async function logoutAction() {
  const tokenHash = await currentTokenHash();
  const s = await getSession();
  if (tokenHash) {
    const { ip } = await requestMeta();
    await withAuthDb(s?.user.id ?? null, async (db) => {
      await db.query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1', [tokenHash]);
      if (s) await audit(db, { clinicId: null, userId: s.user.id, action: 'auth.logout', ip });
    });
  }
  await clearSessionCookie();
  redirect('/login');
}
