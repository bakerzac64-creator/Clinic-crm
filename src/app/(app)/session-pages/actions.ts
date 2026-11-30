'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { checkPage, MAX_PAGE_TEXT, STARTER } from '@/lib/session-pages/content';

export async function createPageAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('automations.edit');
  const title = String(form.get('title') ?? '').trim();
  if (!title) return { error: 'Give the page a title, for example “Your first hyperbaric session”.' };
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'page';
  const { ip } = await requestMeta();
  const id = await tenantDb(s, async (db) => {
    const row = await db.one<{ id: string }>(
      `INSERT INTO session_pages (clinic_id, title, slug, content, compliance_status, updated_by)
       VALUES ($1, $2, $3 || CASE WHEN EXISTS (SELECT 1 FROM session_pages WHERE slug = $3) THEN '-' || substr(md5(random()::text), 1, 4) ELSE '' END,
               $4, 'pass', $5) RETURNING id`,
      [s.clinic.id, title, slug, { text: STARTER }, s.user.id],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'session_page.changed', entity: 'session_page', entityId: row!.id, detail: { created: true }, ip });
    return row!.id;
  });
  redirect(`/session-pages/${id}`);
}

export async function savePageAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('automations.edit');
  const id = String(form.get('id') ?? '');
  const title = String(form.get('title') ?? '').trim();
  const text = String(form.get('text') ?? '');
  const wantPublished = form.get('published') === 'on';
  const isDefault = form.get('is_default') === 'on';
  const serviceIds = form.getAll('service_id').map(String);
  if (!title) return { error: 'The page needs a title.' };
  if (text.length > MAX_PAGE_TEXT) return { error: `Keep the page under ${MAX_PAGE_TEXT} characters.` };
  const check = checkPage(title, text);
  const published = wantPublished && check.claims.length === 0;
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    if (isDefault) await db.query(`UPDATE session_pages SET is_default = false WHERE is_default AND id <> $1`, [id]);
    await db.query(
      `UPDATE session_pages SET title = $2, content = $3, published = $4, is_default = $5, compliance_status = $6,
              flag_reasons = $7, updated_by = $8 WHERE id = $1`,
      [id, title, { text }, published, isDefault, check.claims.length ? 'flagged' : 'pass', check.claims, s.user.id],
    );
    await db.query(`UPDATE services SET session_page_id = NULL WHERE session_page_id = $1 AND NOT (id = ANY($2::uuid[]))`, [id, serviceIds]);
    if (serviceIds.length) await db.query(`UPDATE services SET session_page_id = $1 WHERE id = ANY($2::uuid[])`, [id, serviceIds]);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'session_page.changed', entity: 'session_page', entityId: id, detail: { published, is_default: isDefault }, ip });
  });
  revalidatePath(`/session-pages/${id}`);
  revalidatePath('/session-pages');
  if (wantPublished && !published) {
    return { error: `Saved as a draft. It can’t go live while it ${check.claims.join(', ')}. Health advertising rules don’t allow outcome claims.` };
  }
  if (check.clinical.length) {
    return { warning: `Saved${published ? ' and live' : ''}. It mentions ${check.clinical.join(', ')}. That’s fine for safety notes, but keep it about the visit, not treatment results.` };
  }
  return { ok: published ? 'Saved. The page is live.' : 'Saved as a draft.' };
}

export async function deletePageAction(form: FormData) {
  const s = await requireClinicUser('automations.edit');
  const id = String(form.get('id') ?? '');
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await db.query(`UPDATE services SET session_page_id = NULL WHERE session_page_id = $1`, [id]);
    await db.query(`DELETE FROM session_pages WHERE id = $1`, [id]);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'session_page.changed', entity: 'session_page', entityId: id, detail: { deleted: true }, ip });
  });
  redirect('/session-pages');
}
