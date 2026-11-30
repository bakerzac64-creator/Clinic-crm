import { ActionForm } from '@/components/ActionForm';
import { getSession } from '@/lib/auth/session';
import { withAuthDb } from '@/lib/db';
import { findInvite, MIN_PASSWORD } from '@/lib/invites';
import { ROLE_LABELS, MFA_REQUIRED_ROLES } from '@/lib/permissions';
import { logoutAction } from '../../actions';
import { acceptAsNewUserAction, acceptAsSignedInAction } from './actions';

export const dynamic = 'force-dynamic';

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const inv = await findInvite(token);

  if (!inv) {
    return (
      <div className="auth">
        <div className="card">
          <h1>Invite link not valid</h1>
          <p>This invite has expired, was cancelled, or was already used. Ask the clinic owner to send you a new link.</p>
          <p><a href="/login">Go to sign in</a></p>
        </div>
      </div>
    );
  }

  const s = await getSession();
  const signedIn = s && (!s.user.mfa_enabled || s.mfaPassed) ? s : null;
  const existing = await withAuthDb(null, (db) => db.one('SELECT 1 FROM users WHERE lower(email) = lower($1)', [inv.email]));
  const needs2fa = MFA_REQUIRED_ROLES.includes(inv.role);
  const intro = (
    <>
      <h1>Join {inv.clinic_name}</h1>
      <p className="muted small">
        You’ve been invited as <strong>{ROLE_LABELS[inv.role]}</strong> using <strong>{inv.email}</strong>.
        {needs2fa && ' This role needs two-factor sign-in, so you’ll set up an authenticator app next.'}
      </p>
    </>
  );

  if (signedIn && signedIn.user.email.toLowerCase() === inv.email.toLowerCase()) {
    return (
      <div className="auth">
        <div className="card">
          {intro}
          <form action={acceptAsSignedInAction}>
            <input type="hidden" name="token" value={token} />
            <button type="submit">Join {inv.clinic_name}</button>
          </form>
        </div>
      </div>
    );
  }

  if (signedIn) {
    return (
      <div className="auth">
        <div className="card">
          {intro}
          <div className="notice warn">You’re signed in as {signedIn.user.email}. This invite is for a different email address.</div>
          <form action={logoutAction}>
            <button className="secondary" type="submit">Sign out</button>
          </form>
        </div>
      </div>
    );
  }

  if (existing) {
    return (
      <div className="auth">
        <div className="card">
          {intro}
          <p>You already have a login with this email. Sign in and you’ll come back here to accept.</p>
          <a className="btn" href={`/login?next=/invite/${token}`}>Sign in</a>
        </div>
      </div>
    );
  }

  return (
    <div className="auth">
      <div className="card">
        {intro}
        <ActionForm action={acceptAsNewUserAction} submitLabel="Create my login" pendingLabel="Creating…">
          <input type="hidden" name="token" value={token} />
          <div className="field">
            <label htmlFor="name">Your name</label>
            <input id="name" name="name" autoComplete="name" required autoFocus />
          </div>
          <div className="field">
            <label htmlFor="password">Choose a password</label>
            <input id="password" name="password" type="password" autoComplete="new-password" minLength={MIN_PASSWORD} required />
            <div className="small muted">At least {MIN_PASSWORD} characters. Don’t reuse a password from another site.</div>
          </div>
          <div className="field">
            <label htmlFor="confirm">Type it again</label>
            <input id="confirm" name="confirm" type="password" autoComplete="new-password" minLength={MIN_PASSWORD} required />
          </div>
        </ActionForm>
      </div>
    </div>
  );
}
