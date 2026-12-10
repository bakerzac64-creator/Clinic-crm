import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { requireClinicUser } from '@/lib/auth/session';
import { randomToken } from '@/lib/crypto';
import { authorizeUrl, squareConfig } from '@/lib/payments/square';

const STATE_COOKIE = 'sq_oauth_state';

/** "Connect Square": sends the clinic owner to Square to approve read-only access. */
export async function GET() {
  const s = await requireClinicUser('settings.manage');
  const cfg = squareConfig();
  const base = process.env.APP_BASE_URL ?? '';
  if (!cfg) return NextResponse.redirect(`${base}/payments?square=not_set_up`);
  const state = `${randomToken(16)}.${s.clinic.id}`;
  (await cookies()).set(STATE_COOKIE, state, { httpOnly: true, secure: true, sameSite: 'lax', path: '/api/payments/square', maxAge: 600 });
  return NextResponse.redirect(authorizeUrl(cfg, state));
}
