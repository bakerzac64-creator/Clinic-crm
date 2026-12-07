'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { after } from 'next/server';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime } from '@/lib/format';
import { zonedTimeToUtc } from '@/lib/fresha/parse-utils';
import { parseAudience } from '@/lib/campaigns/audience';
import { campaignDeps, cancelCampaign, queueCampaign, sendDue } from '@/lib/campaigns/engine';

const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();

const DEFAULT_BODY = 'Hi {first_name}, we have new session times this month. Book at {booking_link}';
const DEFAULT_BODY_NO_LINK = 'Hi {first_name}, we have new session times this month. Reply to this text to book.';

export async function createCampaignAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('automations.edit');
  const name = str(form, 'name').slice(0, 80);
  if (!name) return { error: 'Give the campaign a name only your team sees, e.g. “December quiet days”.' };
  const id = await tenantDb(s, async (db) => {
    const link = await db.one<{ u: string | null }>(`SELECT nullif(brand->>'booking_url', '') AS u FROM clinics WHERE id = $1`, [s.clinic.id]);
    const c = await db.one<{ id: string }>(
      `INSERT INTO campaigns (clinic_id, name, body, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
      [s.clinic.id, name, link?.u ? DEFAULT_BODY : DEFAULT_BODY_NO_LINK, s.user.id],
    );
    return c!.id;
  });
  redirect(`/campaigns/${id}`);
}

export async function saveCampaignAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('automations.edit');
  const id = str(form, 'id');
  const name = str(form, 'name').slice(0, 80);
  const body = String(form.get('body') ?? '').replace(/\r\n/g, '\n').trim().slice(0, 612);
  if (!name) return { error: 'Add a name.' };
  const audience = parseAudience({ kind: str(form, 'kind'), days: Number(str(form, 'days')), serviceId: str(form, 'service_id') || undefined });
  const { ip } = await requestMeta();
  const saved = await tenantDb(s, async (db) => {
    const r = await db.one<{ id: string }>(
      `UPDATE campaigns SET name = $2, body = $3, audience = $4 WHERE id = $1 AND status = 'draft' RETURNING id`,
      [id, name, body, JSON.stringify(audience)],
    );
    if (r) await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'campaign.saved', entity: 'campaign', entityId: id, ip });
    return !!r;
  });
  if (!saved) return { error: 'This campaign has already gone out, so it can’t be changed.' };
  revalidatePath(`/campaigns/${id}`);
  return { ok: 'Saved. Check who it goes to and the cost below, then send.' };
}

export async function sendCampaignAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('automations.edit');
  const id = str(form, 'id');
  const expected = Number(str(form, 'expected'));
  if (form.get('confirm') !== 'on') return { error: 'Tick the box to confirm these people agreed to marketing texts.' };
  let sendAt = new Date();
  if (str(form, 'when') === 'later') {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(str(form, 'send_at'));
    if (!m) return { error: 'Choose a date and time to send.' };
    sendAt = zonedTimeToUtc(+m[1], +m[2], +m[3], +m[4], +m[5], s.clinic.timezone);
    if (sendAt.getTime() > Date.now() + 90 * 86400e3) return { error: 'Choose a time in the next 90 days.' };
  }
  const { ip } = await requestMeta();
  const res = await tenantDb(s, async (db) => {
    const r = await queueCampaign(db, { clinicId: s.clinic.id, campaignId: id, userId: s.user.id, sendAt, expected });
    if (r.ok) {
      await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'campaign.sent', entity: 'campaign', entityId: id,
        detail: { recipients: r.queued, send_at: r.sendAt.toISOString() }, ip });
    }
    return r;
  });
  if (!res.ok) return { error: res.error };
  if (res.sendAt.getTime() <= Date.now() + 60_000) {
    const clinicId = s.clinic.id;
    // Send straight after the response; the scheduler picks up anything left over.
    after(() => sendDue(clinicId, campaignDeps(clinicId), { campaignId: id }).then(() => undefined));
  }
  revalidatePath(`/campaigns/${id}`);
  revalidatePath('/campaigns');
  const when = res.delayed
    ? `It’s outside 8 am to 8 pm, so it goes at ${dateTime(res.sendAt, s.clinic.timezone)}.`
    : res.sendAt.getTime() > Date.now() + 60_000 ? `It goes at ${dateTime(res.sendAt, s.clinic.timezone)}.` : 'Sending now.';
  return { ok: `${res.queued} ${res.queued === 1 ? 'text' : 'texts'} queued. ${when}` };
}

export async function cancelCampaignAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('automations.edit');
  const id = str(form, 'id');
  const { ip } = await requestMeta();
  const stopped = await tenantDb(s, async (db) => {
    const n = await cancelCampaign(db, id);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'campaign.cancelled', entity: 'campaign', entityId: id, detail: { stopped: n }, ip });
    return n;
  });
  revalidatePath(`/campaigns/${id}`);
  revalidatePath('/campaigns');
  return { warning: stopped ? `Cancelled. ${stopped} ${stopped === 1 ? 'text' : 'texts'} won’t be sent.` : 'Cancelled. Nothing was waiting to send.' };
}
