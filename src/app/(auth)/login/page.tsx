import { redirect } from 'next/navigation';
import { ActionForm } from '@/components/ActionForm';
import { getSession } from '@/lib/auth/session';
import { loginAction } from '../actions';

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; closed?: string }> }) {
  const { next, closed } = await searchParams;
  const s = await getSession();
  if (s && (!s.user.mfa_enabled || s.mfaPassed)) redirect(next && /^\/invite\/[A-Za-z0-9_-]{20,100}$/.test(next) ? next : '/');
  return (
    <div className="auth">
      <div className="card">
        {closed === '1' && <div className="notice ok small">Your Tendwise account is closed. Thanks for using Tendwise. Get in touch within 60 days if you change your mind.</div>}
        <h1>Sign in</h1>
        <p className="muted small">Individual staff logins only. Never share your password.</p>
        <ActionForm action={loginAction} submitLabel="Sign in" pendingLabel="Signing in…">
          {next && <input type="hidden" name="next" value={next} />}
          <div className="field">
            <label htmlFor="email">Email</label>
            <input id="email" name="email" type="email" autoComplete="username" required autoFocus />
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input id="password" name="password" type="password" autoComplete="current-password" required />
          </div>
        </ActionForm>
        {process.env.DEMO_MODE === '1' && (
          <div className="notice warn small" style={{ marginTop: 14 }}>
            <strong>Demo with made-up clinics and people.</strong> It resets when it restarts. Password for every login: <code>demo-pass-2026</code>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              <li><code>owner@hbot.demo</code>: clinic owner (asks you to set up an authenticator app)</li>
              <li><code>marketing@hbot.demo</code>: marketing role, no phone numbers or revenue</li>
              <li><code>admin@crm.demo</code>: super-admin console (authenticator app too)</li>
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
