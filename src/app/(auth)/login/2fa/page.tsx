import { redirect } from 'next/navigation';
import { ActionForm } from '@/components/ActionForm';
import { getSession } from '@/lib/auth/session';
import { logoutAction, verify2faAction } from '../../actions';

export default async function TwoFactorPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const { next } = await searchParams;
  const s = await getSession();
  if (!s) redirect('/login');
  if (!s.user.mfa_enabled || s.mfaPassed) redirect('/');
  return (
    <div className="auth">
      <div className="card">
        <h1>Two-factor check</h1>
        <p className="muted small">Enter the 6-digit code from your authenticator app.</p>
        <ActionForm action={verify2faAction} submitLabel="Verify" pendingLabel="Checking…">
          {next && <input type="hidden" name="next" value={next} />}
          <div className="field">
            <label htmlFor="code">Code</label>
            <input id="code" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" required autoFocus />
          </div>
        </ActionForm>
        <form action={logoutAction} style={{ marginTop: 12 }}>
          <button className="link small" type="submit">Use a different account</button>
        </form>
      </div>
    </div>
  );
}
