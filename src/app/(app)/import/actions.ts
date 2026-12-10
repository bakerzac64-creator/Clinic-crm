'use server';

import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { parseFreshaAppointmentsCsv, parseFreshaClientsCsv, resourceName } from '@/lib/fresha/csv';
import { importFreshaAppointments, importFreshaClients, setResourceAlias } from '@/lib/fresha/import';
import { processInboundEmail } from '@/lib/fresha/inbound';
import { revalidatePath } from 'next/cache';
import { dateTime, money } from '@/lib/format';

const MAX_BYTES = 15 * 1024 * 1024;

async function readUpload(form: FormData): Promise<{ text: string; name: string } | { error: string }> {
  const file = form.get('file');
  if (!(file instanceof File) || file.size === 0) return { error: 'Choose a CSV file first.' };
  if (file.size > MAX_BYTES) return { error: 'That file is over 15 MB. Export a shorter date range.' };
  if (!/\.csv$/i.test(file.name) && file.type !== 'text/csv') {
    return { error: 'Please export as CSV from Fresha (Excel and PDF files can’t be read yet).' };
  }
  return { text: await file.text(), name: file.name };
}

function summary(lines: (string | false | null | undefined)[]) {
  return lines.filter(Boolean).join('\n');
}

export async function importClientsAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('import.run');
  const up = await readUpload(form);
  if ('error' in up) return { error: up.error };
  const parsed = parseFreshaClientsCsv(up.text, s.clinic.timezone);
  if (parsed.missingColumns.length) {
    return { error: `This doesn’t look like a Fresha client list. Missing columns: ${parsed.missingColumns.join(', ')}.` };
  }
  const { ip } = await requestMeta();
  const stats = await tenantDb(s, async (db) => {
    const stats = await importFreshaClients(db, s.clinic.id, parsed.rows);
    const job = await db.one<{ id: string }>(
      `INSERT INTO import_jobs (clinic_id, user_id, kind, filename, stats, errors) VALUES ($1, $2, 'fresha_clients', $3, $4, $5) RETURNING id`,
      [s.clinic.id, s.user.id, up.name, { ...stats, ignoredColumns: parsed.ignoredColumns }, JSON.stringify(parsed.errors.slice(0, 200))],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'import.fresha_clients', entity: 'import_job', entityId: job!.id, detail: stats, ip });
    return stats;
  });
  return {
    ok: summary([
      `Imported ${stats.rows} rows: ${stats.created} new clients, ${stats.updated} matched to existing records.`,
      stats.consents > 0 && `${stats.consents} marketing opt-ins carried over from Fresha.`,
      parsed.errors.length > 0 && `${parsed.errors.length} ${parsed.errors.length === 1 ? "row" : "rows"} skipped (e.g. line ${parsed.errors[0].line}: ${parsed.errors[0].message}).`,
      parsed.ignoredColumns.length > 0 && `Not imported (by design): ${parsed.ignoredColumns.join(', ')}.`,
    ]),
  };
}

export async function importAppointmentsAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('import.run');
  const up = await readUpload(form);
  if ('error' in up) return { error: up.error };
  const parsed = parseFreshaAppointmentsCsv(up.text, s.clinic.timezone);
  if (parsed.missingColumns.length) {
    return { error: `This doesn’t look like a Fresha appointments report. Missing columns: ${parsed.missingColumns.join(', ')}.` };
  }
  const { ip } = await requestMeta();
  const stats = await tenantDb(s, async (db) => {
    const stats = await importFreshaAppointments(db, s.clinic.id, parsed.rows);
    const job = await db.one<{ id: string }>(
      `INSERT INTO import_jobs (clinic_id, user_id, kind, filename, stats, errors) VALUES ($1, $2, 'fresha_appointments', $3, $4, $5) RETURNING id`,
      [s.clinic.id, s.user.id, up.name, { ...stats, ignoredColumns: parsed.ignoredColumns }, JSON.stringify(parsed.errors.slice(0, 200))],
    );
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'import.fresha_appointments', entity: 'import_job', entityId: job!.id, detail: stats, ip });
    return stats;
  });
  return {
    ok: summary([
      `Imported ${stats.rows} appointments: ${stats.created} new, ${stats.updated} updated.`,
      stats.newClients > 0 && `${stats.newClients} ${stats.newClients === 1 ? "client wasn’t" : "clients weren’t"} in the CRM yet and ${stats.newClients === 1 ? "was" : "were"} added.`,
      parsed.errors.length > 0 && `${parsed.errors.length} ${parsed.errors.length === 1 ? "row" : "rows"} skipped (e.g. line ${parsed.errors[0].line}: ${parsed.errors[0].message}).`,
      parsed.ignoredColumns.length > 0 && `Not imported (by design): ${parsed.ignoredColumns.join(', ')}.`,
      'Client stages (lead, active, lapsed…) were updated from the bookings.',
    ]),
  };
}

export async function testEmailAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('import.run');
  const raw = String(form.get('raw') ?? '');
  const subject = String(form.get('subject') ?? '');
  if (!raw.trim()) return { error: 'Paste the email text first.' };
  const dryRun = form.get('apply') !== 'on';
  const isHtml = /<(table|td|div|span|p)\b/i.test(raw);
  const input = subject ? (isHtml ? { subject, html: raw } : { subject, text: raw }) : raw;
  const { parsed, result, summary, messages } = await processInboundEmail(s.clinic.id, input, { userId: s.user.id, dryRun });
  if (summary !== undefined) {
    if (!summary) return { error: 'This looks like a Fresha monthly summary, but the figures couldn’t be read. Try pasting the raw email source.' };
    const m = (c: number | null) => (c === null ? '?' : money(c));
    const lines = [
      `Fresha monthly summary for ${new Intl.DateTimeFormat('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(summary.month))}`,
      `Sales ${m(summary.salesCents)} · ${summary.appointments ?? '?'} appointments · average sale ${m(summary.avgSaleCents)}`,
      `Occupancy ${summary.occupancy === null ? '?' : `${Math.round(summary.occupancy * 100)}%`} · ${summary.clients ?? '?'} clients (${summary.newClients ?? '?'} new, ${summary.returningClients ?? '?'} returning)`,
      dryRun ? '\nDry run only. Tick “Apply it” to save it as the baseline on your dashboard.' : '\nSaved. Your dashboard now compares against it.',
    ];
    if (!dryRun) revalidatePath('/dashboard');
    return { ok: lines.join('\n') };
  }
  if (messages?.length && result) {
    const lines = [
      'Fresha client message',
      ...messages.map((m) => `${m.clientName}: “${m.message}”`),
      `\n${result.message}${dryRun ? '\nDry run only. Tick “Apply it” to add it to the to-do list.' : '. Reply to them in Fresha, then tick it off.'}`,
    ];
    if (!dryRun) revalidatePath('/todo');
    return { ok: lines.join('\n') };
  }
  if (!parsed && result) return result.status === 'failed' ? { error: result.message } : { ok: result.message };
  if (!parsed) return { error: 'Couldn’t read that email.' };
  const lines = [
    `Event: ${parsed.kind}`,
    `Client: ${parsed.clientName ?? '?'}`,
    `Service: ${parsed.service ?? '?'}${parsed.durationMin ? ` (${parsed.durationMin} min)` : ''}`,
    `When: ${parsed.startsAt ? dateTime(parsed.startsAt, s.clinic.timezone) : '?'}`,
    parsed.teamMember ? `Team member: ${parsed.teamMember}` : '',
    `Chamber/resource: ${parsed.resource ?? resourceName('', parsed.teamMember ?? '') ?? '—'}${parsed.resource || !parsed.teamMember ? '' : ' (from the team member; your chamber mapping below wins)'}`,
    `Fresha ref: ${parsed.ref ?? '?'}`,
    parsed.missing.length ? `Couldn’t read: ${parsed.missing.join(', ')}` : '',
    result ? `\nResult: ${result.message}` : '\nDry run only. Tick “Apply it” to save.',
  ];
  return result?.status === 'failed' ? { error: lines.filter(Boolean).join('\n') } : { ok: lines.filter(Boolean).join('\n') };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Saves the Fresha team member → chamber mapping. Field alias_<id> = resource id or "none". */
export async function saveChamberMapAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('import.run');
  const { ip } = await requestMeta();
  const changes: { aliasId: string; resourceId: string | null }[] = [];
  for (const [k, v] of form.entries()) {
    const m = k.match(/^alias_(.+)$/);
    if (!m || !UUID.test(m[1])) continue;
    const val = String(v);
    if (val !== 'none' && !UUID.test(val)) continue;
    changes.push({ aliasId: m[1], resourceId: val === 'none' ? null : val });
  }
  if (!changes.length) return { error: 'Nothing to save yet. Import an appointments CSV first.' };
  const result = await tenantDb(s, async (db) => {
    let moved = 0;
    let changed = 0;
    for (const c of changes) {
      const cur = await db.one<{ resource_id: string | null; confirmed: boolean }>(
        'SELECT resource_id, confirmed FROM resource_aliases WHERE id = $1', [c.aliasId],
      );
      if (!cur) continue;
      if (c.resourceId) {
        const ok = await db.one('SELECT 1 FROM resources WHERE id = $1', [c.resourceId]);
        if (!ok) continue;
      }
      if (cur.resource_id === c.resourceId && cur.confirmed) continue;
      const r = await setResourceAlias(db, c.aliasId, c.resourceId);
      if (!r) continue;
      if (cur.resource_id !== c.resourceId) {
        changed++;
        moved += r.bookingsMoved;
        await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'import.chamber_mapping', entity: 'resource_alias', entityId: c.aliasId, detail: { name: r.name, resourceId: c.resourceId }, ip });
      }
    }
    return { moved, changed };
  });
  revalidatePath('/import');
  revalidatePath('/calendar');
  return {
    ok: result.changed
      ? `Saved. ${result.changed} ${result.changed === 1 ? 'name' : 'names'} changed, ${result.moved} past ${result.moved === 1 ? 'booking' : 'bookings'} moved to the new chamber.`
      : 'Saved. The mapping is confirmed as it is.',
  };
}
