import { redirect } from 'next/navigation';
import QRCode from 'qrcode';
import { ActionForm } from '@/components/ActionForm';
import { getSession, mfaRequired } from '@/lib/auth/session';
import { newTotpSecret, totpUri } from '@/lib/auth/totp';
import { savePendingTotpSecret } from '@/lib/auth/mfa';
import { enable2faAction, logoutAction } from '../actions';

export const dynamic = 'force-dynamic';

export default async function SetupTwoFactorPage() {
  const s = await getSession();
  if (!s) redirect('/login');
  if (s.user.mfa_enabled) redirect('/');

  // A fresh secret each visit; it only becomes active once a code is confirmed.
  const secret = newTotpSecret();
  await savePendingTotpSecret(s.user.id, secret);
  const qr = await QRCode.toDataURL(totpUri(s.user.email, secret), { margin: 1, width: 200 });

  return (
    <div className="auth">
      <div className="card">
        <h1>Turn on two-factor</h1>
        <p className="muted small">
          {mfaRequired(s)
            ? 'Your role requires two-factor sign-in. '
            : 'Two-factor keeps client data safe if your password leaks. '}
          Scan this with an authenticator app (Google Authenticator, 1Password, Microsoft Authenticator), then enter the code it shows.
        </p>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={qr} alt="Authenticator QR code" width={200} height={200} style={{ display: 'block', margin: '8px auto' }} />
        <p className="small muted" style={{ textAlign: 'center', wordBreak: 'break-all' }}>
          Can’t scan? Enter this key: <code>{secret}</code>
        </p>
        <ActionForm action={enable2faAction} submitLabel="Turn on two-factor" pendingLabel="Checking…">
          <div className="field">
            <label htmlFor="code">6-digit code</label>
            <input id="code" name="code" inputMode="numeric" autoComplete="one-time-code" required autoFocus />
          </div>
        </ActionForm>
        <form action={logoutAction} style={{ marginTop: 12 }}>
          <button className="link small" type="submit">Sign out</button>
        </form>
      </div>
    </div>
  );
}
