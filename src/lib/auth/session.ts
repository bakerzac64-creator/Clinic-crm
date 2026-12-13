import 'server-only';
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { randomToken, sha256 } from '../crypto';
import { withAuthDb, withTenant, type Db } from '../db';
import { MFA_REQUIRED_ROLES, permissionsFor, supportPermissions, type Permission, type Role, type SupportScope } from '../permissions';

export const SESSION_COOKIE = 'crm_session';
/** Sessions expire after 12 hours of inactivity (spec). */
export const IDLE_TIMEOUT_HOURS = 12;

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  mfa_enabled: boolean;
  is_platform_admin: boolean;
  /** False only for a self-serve signup that hasn't clicked its confirm-email link yet. */
  email_verified: boolean;
}

export interface SessionState {
  sessionId: string;
  mfaPassed: boolean;
  user: SessionUser;
  clinic: { id: string; name: string; timezone: string; spaceWord: string; clinicType: string } | null;
  role: Role | null;
  permissions: Set<Permission>;
  /** Set when a platform admin is inside a clinic under an owner's support grant. */
  support: { grantId: string; scope: SupportScope; expiresAt: Date } | null;
}

export async function requestMeta() {
  const h = await headers();
  return {
    ip: h.get('x-forwarded-for')?.split(',')[0].trim() ?? h.get('x-real-ip') ?? null,
    userAgent: h.get('user-agent') ?? null,
  };
}

/** Creates a session row and sets the cookie. Returns the token hash. */
export async function createSession(db: Db, userId: string, mfaPassed: boolean): Promise<string> {
  const token = randomToken();
  const meta = await requestMeta();
  await db.query(
    `INSERT INTO sessions (token_hash, user_id, mfa_passed, ip, user_agent) VALUES ($1, $2, $3, $4, $5)`,
    [sha256(token), userId, mfaPassed, meta.ip, meta.userAgent],
  );
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    // Cookie lives a little longer than the idle window; the DB check is authoritative.
    maxAge: 60 * 60 * 24 * 7,
  });
  return sha256(token);
}

export async function clearSessionCookie() {
  (await cookies()).delete(SESSION_COOKIE);
}

export async function currentTokenHash(): Promise<string | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return token ? sha256(token) : null;
}

/** Loads the session, or null if missing, revoked or idle for 12h. */
export async function getSession(): Promise<SessionState | null> {
  const tokenHash = await currentTokenHash();
  if (!tokenHash) return null;

  const row = await withAuthDb(null, (db) =>
    db.one<{
      session_id: string; mfa_passed: boolean; active_clinic_id: string | null; last_seen_at: Date;
      id: string; email: string; name: string; mfa_enabled: boolean; is_platform_admin: boolean; email_verified: boolean;
    }>(
      `SELECT s.id AS session_id, s.mfa_passed, s.active_clinic_id, s.last_seen_at,
              u.id, u.email, u.name, u.mfa_enabled, u.is_platform_admin, u.email_verified_at IS NOT NULL AS email_verified
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.revoked_at IS NULL
         AND s.last_seen_at > now() - make_interval(hours => $2)`,
      [tokenHash, IDLE_TIMEOUT_HOURS],
    ),
  );
  if (!row) return null;

  // Touch at most once a minute.
  if (Date.now() - new Date(row.last_seen_at).getTime() > 60_000) {
    await withAuthDb(null, (db) => db.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [row.session_id]));
  }

  const user: SessionUser = {
    id: row.id, email: row.email, name: row.name, mfa_enabled: row.mfa_enabled, is_platform_admin: row.is_platform_admin,
    email_verified: row.email_verified,
  };
  let clinic: SessionState['clinic'] = null;
  let role: Role | null = null;
  let permissions = new Set<Permission>();
  let support: SessionState['support'] = null;

  if (row.active_clinic_id) {
    const m = await withTenant({ clinicId: row.active_clinic_id, userId: row.id }, (db) =>
      db.one<{ role: Role; permission_overrides: Record<string, boolean>; id: string; name: string; timezone: string; space_word: string; clinic_type: string }>(
        `SELECT m.role, m.permission_overrides, c.id, c.name, c.timezone, c.space_word, c.clinic_type
         FROM memberships m JOIN clinics c ON c.id = m.clinic_id
         WHERE m.user_id = $1 AND m.clinic_id = $2 AND m.status = 'active' AND c.status <> 'closed'`,
        [row.id, row.active_clinic_id],
      ),
    );
    if (m) {
      clinic = { id: m.id, name: m.name, timezone: m.timezone, spaceWord: m.space_word, clinicType: m.clinic_type };
      role = m.role;
      permissions = permissionsFor(m.role, m.permission_overrides);
    } else if (row.is_platform_admin) {
      // No membership: only an unexpired, unrevoked grant from the clinic lets support in.
      const g = await withTenant({ clinicId: row.active_clinic_id, userId: row.id }, (db) =>
        db.one<{ grant_id: string; scope: SupportScope; expires_at: Date; id: string; name: string; timezone: string; space_word: string; clinic_type: string }>(
          `SELECT g.id AS grant_id, g.scope, g.expires_at, c.id, c.name, c.timezone, c.space_word, c.clinic_type
           FROM support_grants g JOIN clinics c ON c.id = g.clinic_id
           WHERE g.clinic_id = $2 AND g.support_user_id = $1 AND g.revoked_at IS NULL
             AND g.expires_at > now() AND c.status <> 'closed'
           ORDER BY g.expires_at DESC LIMIT 1`,
          [row.id, row.active_clinic_id],
        ),
      );
      if (g) {
        clinic = { id: g.id, name: g.name, timezone: g.timezone, spaceWord: g.space_word, clinicType: g.clinic_type };
        support = { grantId: g.grant_id, scope: g.scope, expiresAt: new Date(g.expires_at) };
        permissions = supportPermissions(g.scope);
      }
    }
  }

  return { sessionId: row.session_id, mfaPassed: row.mfa_passed, user, clinic, role, permissions, support };
}

/** Whether this user must have 2FA turned on before doing anything. */
export function mfaRequired(s: SessionState): boolean {
  return s.user.is_platform_admin || (s.role !== null && MFA_REQUIRED_ROLES.includes(s.role));
}

/** Guard for clinic screens. Walks the user through 2FA / clinic choice as needed. */
export type ClinicSession = SessionState & { clinic: NonNullable<SessionState['clinic']> };

export async function requireClinicUser(perm?: Permission): Promise<ClinicSession> {
  const s = await getSession();
  if (!s) redirect('/login');
  if (s.user.mfa_enabled && !s.mfaPassed) redirect('/login/2fa');
  if (!s.clinic || (!s.role && !s.support)) redirect(s.user.is_platform_admin ? '/admin' : '/select-clinic');
  if (mfaRequired(s) && !s.user.mfa_enabled) redirect('/setup-2fa');
  if (!s.user.email_verified) redirect('/verify-email');
  if (perm && !s.permissions.has(perm)) redirect('/forbidden');
  return s as ClinicSession;
}

/** Guard for screens that only need a fully signed-in user (2FA passed if enabled). */
export async function requireSignedIn(): Promise<SessionState> {
  const s = await getSession();
  if (!s) redirect('/login');
  if (s.user.mfa_enabled && !s.mfaPassed) redirect('/login/2fa');
  return s;
}

export async function requirePlatformAdmin(): Promise<SessionState> {
  const s = await requireSignedIn();
  if (!s.user.is_platform_admin) redirect('/forbidden');
  if (!s.user.mfa_enabled) redirect('/setup-2fa');
  return s;
}

/** Shorthand for running tenant queries as the signed-in user. */
export function tenantDb<T>(
  s: { clinic: { id: string }; user: { id: string }; support?: SessionState['support'] },
  fn: (db: Db) => Promise<T>,
) {
  return withTenant({ clinicId: s.clinic.id, userId: s.user.id, readOnly: s.support?.scope === 'read' }, fn);
}
