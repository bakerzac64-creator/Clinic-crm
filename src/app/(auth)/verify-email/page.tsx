import { redirect } from 'next/navigation';
import { ActionForm } from '@/components/ActionForm';
import { requireSignedIn } from '@/lib/auth/session';
import { resendVerificationAction } from './actions';

export const dynamic = 'force-dynamic';

export default async function VerifyEmailPage() {
  const s = await requireSignedIn();
  if (s.user.email_verified) redirect('/');
  return (
    <div className="auth">
      <div className="card">
        <h1>Confirm your email</h1>
        <p>
          We sent a link to <strong>{s.user.email}</strong>. Click it to finish setting up your clinic. It’s in the
          “Welcome to Tendwise” email.
        </p>
        <p className="muted small">Can’t find it? Check your junk folder, or send it again.</p>
        <ActionForm action={resendVerificationAction} submitLabel="Send it again" pendingLabel="Sending…">
          <span />
        </ActionForm>
        <p className="small" style={{ marginTop: 12 }}>Wrong address? Email hello@tendwise.com.au and we’ll fix it.</p>
      </div>
    </div>
  );
}
