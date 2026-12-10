import { timingSafeEqual } from 'node:crypto';
import { cookies } from 'next/headers';
import { NextResponse, type NextRequest } from 'next/server';
import { audit } from '@/lib/audit';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { exchangeCode, squareConfig } from '@/lib/payments/square';
import { saveSquareConnection, syncSquare } from '@/lib/payments/square-link';

const STATE_COOKIE = 'sq_oauth_state';

/** Square sends the owner back here after they approve (or decline) the connection. */
export async function GET(req: NextRequest) {
  const s = await requireClinicUser('settings.manage');
  const base = process.env.APP_BASE_URL ?? '';
  const back = (result: string) => NextResponse.redirect(`${base}/payments?square=${result}`);
  const cfg = squareConfig();
  if (!cfg) return back('not_set_up');
  const jar = await cookies();
  const expected = jar.get(STATE_COOKIE)?.value ?? '';
  jar.delete(STATE_COOKIE);
  const state = req.nextUrl.searchParams.get('state') ?? '';
  const code = req.nextUrl.searchParams.get('code');
  const sameState = expected.length > 0 && expected.length === state.length && timingSafeEqual(Buffer.from(expected), Buffer.from(state));
  // The approval must come back to the same clinic that started it.
  if (!sameState || !state.endsWith(`.${s.clinic.id}`)) return back('expired');
  if (!code) return back('declined');
  try {
    const tokens = await exchangeCode(cfg, code);
    await tenantDb(s, async (db) => {
      await saveSquareConnection(db, s.clinic.id, tokens);
      await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'payment_link.connected', entity: 'integration', detail: { provider: 'square' } });
      await syncSquare(db, s.clinic.id, cfg);
    });
    return back('connected');
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    console.error('square connect failed', msg);
    return back(/integrations_external_account_uq|duplicate key/.test(msg) ? 'in_use' : 'failed');
  }
}
