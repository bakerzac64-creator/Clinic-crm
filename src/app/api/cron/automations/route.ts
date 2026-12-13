import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { withAuthDb, withTenant } from '@/lib/db';
import { runAutomations } from '@/lib/messaging/engine';
import { campaignDeps, sendDue } from '@/lib/campaigns/engine';
import { sendDueMessages } from '@/lib/messaging/dispatch';
import { reportError } from '@/lib/errors';

/**
 * Scheduler hook: POST with `Authorization: Bearer $CRON_SECRET` every few
 * minutes (EventBridge in AWS). Drafts messages for every active clinic, each
 * in its own tenant transaction, sends approved automation texts and emails
 * that are due, and sends text campaign texts that are due.
 * Off unless CRON_SECRET is set.
 */
export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  const given = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
  if (!secret || given.length !== secret.length || !timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  const clinics = await withAuthDb(null, (db) => db.query<{ clinic_id: string }>('SELECT clinic_id FROM clinics_for_automation_run()'));
  let drafted = 0;
  let queued = 0;
  let failed = 0;
  let campaignTexts = 0;
  let sentTexts = 0;
  let sentEmails = 0;
  for (const { clinic_id } of clinics) {
    try {
      const r = await withTenant({ clinicId: clinic_id, userId: null }, (db) => runAutomations(db, clinic_id));
      drafted += r.drafted;
      queued += r.queued;
      const d = await sendDueMessages({ withDb: (fn) => withTenant({ clinicId: clinic_id, userId: null }, fn) });
      sentTexts += d.sms;
      sentEmails += d.email;
      const c = await sendDue(clinic_id, campaignDeps(clinic_id));
      campaignTexts += c.sent;
    } catch (e) {
      failed++;
      await reportError(e, { where: 'cron automations', clinicId: clinic_id });
    }
  }
  // Clinics closed more than 60 days ago: delete their data for good (src/lib/privacy.ts).
  let purged = 0;
  try {
    purged = (await withAuthDb(null, (db) => db.one<{ n: number }>('SELECT purge_closed_clinics() AS n')))?.n ?? 0;
  } catch (e) {
    failed++;
    await reportError(e, { where: 'cron purge closed clinics' });
  }
  return NextResponse.json({ ok: failed === 0, clinics: clinics.length, drafted, queued, sentTexts, sentEmails, campaignTexts, purged, failed });
}
