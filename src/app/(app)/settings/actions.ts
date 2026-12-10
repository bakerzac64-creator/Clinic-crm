'use server';

import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';

/** Revoke one of your own sessions, or (owners) any session of a staff member in this clinic. */
export async function revokeSessionAction(form: FormData) {
  const s = await requireClinicUser();
  const sessionId = String(form.get('session_id') ?? '');
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const target = await db.one<{ user_id: string }>('SELECT user_id FROM sessions WHERE id = $1', [sessionId]);
    if (!target) return;
    const isOwn = target.user_id === s.user.id;
    if (!isOwn) {
      if (!s.permissions.has('staff.manage')) return;
      // Owner may only revoke sessions of people who are members of this clinic.
      const member = await db.one('SELECT 1 FROM memberships WHERE user_id = $1 AND clinic_id = $2', [target.user_id, s.clinic.id]);
      if (!member) return;
    }
    await db.query('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [sessionId]);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'session.revoked', entity: 'session', entityId: sessionId, detail: { target_user: target.user_id }, ip });
  });
  revalidatePath('/settings');
}

const PARKING_MAX = 200; // the database allows 200 too

/** Address and parking directions for a location. Parking goes into booking confirmations and reminders. */
export async function saveLocationAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const id = String(form.get('id') ?? '');
  const address = String(form.get('address') ?? '').trim().slice(0, 200) || null;
  const parking = String(form.get('parking') ?? '').replace(/\s+/g, ' ').trim();
  if (parking.length > PARKING_MAX) return { error: `Please keep parking directions under ${PARKING_MAX} characters (they go in a text message).` };
  const bookingUrl = String(form.get('booking_app_url') ?? '').trim().slice(0, 300) || null;
  if (bookingUrl && !/^https:\/\/[^\s]+$/.test(bookingUrl)) return { error: 'The booking system link should start with https://' };
  const { ip } = await requestMeta();
  const done = await tenantDb(s, async (db) => {
    const row = await db.one<{ id: string }>(`UPDATE locations SET address = $2, parking = $3, booking_app_url = $4 WHERE id = $1 RETURNING id`, [id, address, parking || null, bookingUrl]);
    if (row) await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'location.updated', entity: 'location', entityId: id, detail: { parking: !!parking }, ip });
    return !!row;
  });
  if (!done) return { error: 'That location no longer exists.' };
  revalidatePath('/settings');
  return { ok: parking ? 'Saved. Booking confirmations and reminders now include the parking directions.' : 'Saved.' };
}
