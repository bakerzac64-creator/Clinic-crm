import { NextResponse } from 'next/server';
import { withAuthDb, withTenant } from '@/lib/db';
import { squareConfig, verifySquareSignature } from '@/lib/payments/square';
import { handleSquareEvent, type SquareWebhookEvent } from '@/lib/payments/square-link';
import { reportError } from '@/lib/errors';

/**
 * Square webhook for every connected clinic: payments and refunds land within
 * seconds. Square signs each call; unsigned or wrongly signed calls are refused.
 * Answers 200 for events we don't need, so Square doesn't retry them.
 */
export async function POST(req: Request) {
  const cfg = squareConfig();
  if (!cfg?.webhookKey) return NextResponse.json({ error: 'not set up' }, { status: 503 });
  const raw = await req.text();
  const url = process.env.SQUARE_WEBHOOK_URL ?? `${process.env.APP_BASE_URL ?? ''}/api/inbound/square`;
  if (!verifySquareSignature(cfg.webhookKey, url, raw, req.headers.get('x-square-hmacsha256-signature'))) {
    return NextResponse.json({ error: 'bad signature' }, { status: 401 });
  }
  let ev: SquareWebhookEvent;
  try { ev = JSON.parse(raw); } catch { return NextResponse.json({ error: 'bad json' }, { status: 400 }); }
  if (!ev.merchant_id) return NextResponse.json({ status: 'ignored' });
  const clinicId = await withAuthDb(null, async (db) =>
    (await db.one<{ id: string | null }>('SELECT clinic_id_for_payment_account($1, $2) AS id', ['square', ev.merchant_id]))?.id ?? null);
  if (!clinicId) return NextResponse.json({ status: 'unknown merchant' });
  try {
    const status = await withTenant({ clinicId, userId: null }, (db) => handleSquareEvent(db, clinicId, cfg, ev));
    return NextResponse.json({ status });
  } catch (e) {
    await reportError(e, { where: 'Square webhook' });
    // Let Square retry; the daily catch-up sync also covers it.
    return NextResponse.json({ error: 'failed' }, { status: 500 });
  }
}
