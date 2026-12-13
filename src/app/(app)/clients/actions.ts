'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { recordCallConsent } from '@/lib/calls';
import { findClinicalWording } from '@/lib/clinical';
import { findClient } from '@/lib/fresha/import';
import { normalizeAuPhone, normalizeEmail } from '@/lib/phone';
import { eraseClient } from '@/lib/privacy';

const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();

function clinicalWarning(hits: string[]) {
  return `These notes look like they contain clinical information (${hits.join(', ')}). The CRM is for contact and booking details only, so please leave health details in your clinical system. Tick “Save anyway” if this is not clinical.`;
}

export async function createClientAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('clients.write');
  const first = str(form, 'first_name');
  if (!first) return { error: 'First name is required.' };
  const phone = str(form, 'phone') || null;
  const emailRaw = str(form, 'email');
  const email = normalizeEmail(emailRaw);
  if (emailRaw && !email) return { error: 'That email address doesn’t look right.' };
  const notes = str(form, 'notes') || null;
  const hits = findClinicalWording(notes);
  if (hits.length && form.get('confirm_notes') !== 'on') return { warning: clinicalWarning(hits) };

  const phoneE164 = normalizeAuPhone(phone);
  const { ip } = await requestMeta();
  const result = await tenantDb(s, async (db) => {
    const dup = await findClient(db, { email, phoneE164 });
    if (dup) return { dup };
    const partner = str(form, 'referral_partner_id') || null;
    const c = await db.one<{ id: string }>(
      `INSERT INTO clients (clinic_id, first_name, last_name, phone, phone_e164, email, source, referral_partner_id, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [s.clinic.id, first, str(form, 'last_name') || null, phone, phoneE164, email, str(form, 'source') || 'Manual', partner, notes],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'client.created', entity: 'client', entityId: c!.id, ip });

    if (form.get('add_lead') === 'on') {
      const stage = await db.one<{ id: string }>(`SELECT id FROM pipeline_stages ORDER BY position LIMIT 1`);
      if (stage) {
        const l = await db.one<{ id: string }>(
          `INSERT INTO leads (clinic_id, client_id, pipeline_stage_id, source, owner_user_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [s.clinic.id, c!.id, stage.id, str(form, 'source') || 'Manual', s.user.id],
        );
        await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'lead.created', entity: 'lead', entityId: l!.id, ip });
      }
    }
    for (const channel of ['sms', 'email'] as const) {
      if (form.get(`consent_${channel}`) === 'on') {
        await db.query(
          `INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via)
           VALUES ($1, $2, $3, 'marketing', 'granted', $4, 'verbal')`,
          [s.clinic.id, c!.id, channel, `Verbal consent recorded by ${s.user.name}: happy to receive offers and news by ${channel === 'sms' ? 'SMS' : 'email'}`],
        );
      }
    }
    return { id: c!.id };
  });
  if ('dup' in result) {
    return { error: 'A client with that phone or email already exists.', link: { href: `/clients/${result.dup}`, label: 'Open their record' } };
  }
  redirect(`/clients/${result.id}`);
}

export async function updateClientAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('clients.write');
  const id = str(form, 'id');
  const notes = str(form, 'notes') || null;
  const hits = findClinicalWording(notes);
  if (hits.length && form.get('confirm_notes') !== 'on') return { warning: clinicalWarning(hits) };
  const canContact = s.permissions.has('clients.contact_details');
  const phone = str(form, 'phone') || null;
  const emailRaw = str(form, 'email');
  const email = normalizeEmail(emailRaw);
  if (canContact && emailRaw && !email) return { error: 'That email address doesn’t look right.' };
  const { ip } = await requestMeta();

  await tenantDb(s, async (db) => {
    await db.query(
      `UPDATE clients SET first_name = $2, last_name = $3, source = $4, referral_partner_id = $5, notes = $6,
         tags = $7, no_auto_text = $8
       WHERE id = $1`,
      [id, str(form, 'first_name'), str(form, 'last_name') || null, str(form, 'source') || null,
       str(form, 'referral_partner_id') || null, notes,
       str(form, 'tags').split(',').map((t) => t.trim()).filter(Boolean), form.get('no_auto_text') === 'on'],
    );
    if (canContact) {
      await db.query(`UPDATE clients SET phone = $2, phone_e164 = $3, email = $4 WHERE id = $1`, [id, phone, normalizeAuPhone(phone), email]);
    }
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'client.updated', entity: 'client', entityId: id, ip });
  });
  revalidatePath(`/clients/${id}`);
  return { ok: 'Saved.' };
}

export async function addLeadForClientAction(form: FormData) {
  const s = await requireClinicUser('leads.write');
  const clientId = str(form, 'client_id');
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const stage = await db.one<{ id: string }>(`SELECT id FROM pipeline_stages ORDER BY position LIMIT 1`);
    const client = await db.one<{ source: string | null }>(`SELECT source FROM clients WHERE id = $1`, [clientId]);
    if (!stage || !client) return;
    const l = await db.one<{ id: string }>(
      `INSERT INTO leads (clinic_id, client_id, pipeline_stage_id, source, owner_user_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [s.clinic.id, clientId, stage.id, client.source, s.user.id],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'lead.created', entity: 'lead', entityId: l!.id, ip });
  });
  revalidatePath(`/clients/${clientId}`);
}

/** Staff record “please don't call me” (stops all calls), or that they said yes on the phone. */
export async function setCallConsentAction(form: FormData) {
  const s = await requireClinicUser('clients.write');
  const id = str(form, 'client_id');
  const granted = str(form, 'granted') === '1';
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const c = await db.one<{ id: string }>(`SELECT id FROM clients WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!c) return;
    await recordCallConsent(db, {
      clinicId: s.clinic.id, clientId: id, granted, via: granted ? 'verbal' : 'staff',
      wording: granted
        ? `Recorded by ${s.user.name}: said they're happy to be called about their enquiry, possibly by an AI assistant`
        : `Recorded by ${s.user.name}: asked not to be called`,
    });
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: granted ? 'call_consent.granted' : 'call_consent.withdrawn', entity: 'client', entityId: id, ip });
  });
  revalidatePath(`/clients/${id}`);
  revalidatePath('/pipeline');
}

/** Staff record that the client said yes (or no) to marketing texts, e.g. at the front desk. */
export async function setMarketingSmsConsentAction(form: FormData) {
  const s = await requireClinicUser('clients.write');
  const id = str(form, 'client_id');
  const granted = str(form, 'granted') === '1';
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    const c = await db.one<{ id: string }>(`SELECT id FROM clients WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!c) return;
    await db.query(
      `INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at, withdrawn_at)
       VALUES ($1, $2, 'sms', 'marketing', $3, $4, 'verbal', clock_timestamp(), CASE WHEN $3 = 'withdrawn' THEN clock_timestamp() END)`,
      [s.clinic.id, id, granted ? 'granted' : 'withdrawn',
       granted ? `Verbal consent recorded by ${s.user.name}: happy to receive offers and news by SMS`
               : `Recorded by ${s.user.name}: doesn't want offers or news by SMS`],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: granted ? 'marketing_consent.granted' : 'marketing_consent.withdrawn', entity: 'client', entityId: id, ip });
  });
  revalidatePath(`/clients/${id}`);
}

/** Owner only: erase a client who asked to be deleted (privacy request). See src/lib/privacy.ts. */
export async function eraseClientAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  const id = str(form, 'id');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { error: 'Client not found.' };
  if (str(form, 'confirm').toUpperCase() !== 'DELETE') return { error: 'Type DELETE in the box to confirm.' };
  const { ip } = await requestMeta();
  const r = await tenantDb(s, async (db) => {
    const out = await eraseClient(db, s.clinic.id, id);
    if (out.ok) {
      await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'client.erased', entity: 'client', entityId: id, detail: { bookingsKept: out.bookingsKept }, ip });
    }
    return out;
  });
  if (!r.ok) return { error: r.error };
  revalidatePath('/clients');
  redirect('/clients?erased=1');
}
