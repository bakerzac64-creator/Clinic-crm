import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { withAuthDb, withTenant } from '@/lib/db';
import { squareConfig } from '@/lib/payments/square';
import { syncSquare } from '@/lib/payments/square-link';
import { syncNabFile } from '@/lib/payments/nab-link';
import { reportError } from '@/lib/errors';

/**
 * Scheduler hook for live payment links: POST with `Authorization: Bearer $CRON_SECRET`
 * hourly. Catches up Square (anything a webhook missed, and keeps tokens fresh)
 * and collects NAB's daily transaction file. Each clinic runs in its own tenant transaction.
 */
export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  const given = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
  if (!secret || given.length !== secret.length || !timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  const links = await withAuthDb(null, (db) => db.query<{ clinic_id: string; type: string }>('SELECT clinic_id, type FROM payment_links_to_sync()'));
  const square = squareConfig();
  let synced = 0;
  let payments = 0;
  let failed = 0;
  for (const l of links) {
    try {
      const r = await withTenant({ clinicId: l.clinic_id, userId: null }, (db) =>
        l.type === 'square' && square ? syncSquare(db, l.clinic_id, square)
          : l.type === 'nab_file' ? syncNabFile(db, l.clinic_id)
            : Promise.resolve(null));
      if (r) { synced++; payments += r.created; } else failed++;
    } catch (e) {
      failed++;
      await reportError(e, { where: `cron payments (${l.type})`, clinicId: l.clinic_id });
    }
  }
  return NextResponse.json({ ok: failed === 0, links: links.length, synced, payments, failed });
}
