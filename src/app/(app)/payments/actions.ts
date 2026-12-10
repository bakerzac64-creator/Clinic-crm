'use server';

import { revalidatePath } from 'next/cache';
import type { ActionResult } from '@/components/ActionForm';
import { audit } from '@/lib/audit';
import { requestMeta, requireClinicUser, tenantDb } from '@/lib/auth/session';
import { FIELD_ORDER, type ColumnMap } from '@/lib/payments/columns';
import { parsePaymentsCsv } from '@/lib/payments/csv';
import { looksLikeNabFile, parseNabFile } from '@/lib/payments/nab-file';
import { isProvider, PROVIDER_INFO } from '@/lib/payments/providers';
import { matchPayment, recordPayments, type MatchChoice } from '@/lib/payments/record';
import { revokeTokens, squareConfig } from '@/lib/payments/square';
import { loadSquareLink, markSquareDisconnected, squareToken, syncSquare } from '@/lib/payments/square-link';
import { loadNabLink, saveNabLink, syncNabFile } from '@/lib/payments/nab-link';

const MAX_BYTES = 15 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Payments show money, so only people who may see revenue can see or match them. */
const requirePaymentsUser = () => requireClinicUser('revenue.view');

function readMapping(form: FormData): ColumnMap | undefined {
  if (form.get('mapping') !== 'on') return undefined;
  const map: ColumnMap = {};
  for (const f of FIELD_ORDER) {
    const v = String(form.get(`col_${f}`) ?? '');
    if (/^\d{1,3}$/.test(v)) map[f] = Number(v);
  }
  return map;
}

export async function importPaymentsAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requirePaymentsUser();
  if (!s.permissions.has('import.run')) return { error: 'You don’t have permission to run imports. Ask the clinic owner.' };
  const provider = String(form.get('provider') ?? '');
  if (!isProvider(provider)) return { error: 'Pick who supplies the card machine first.' };
  const file = form.get('file');
  if (!(file instanceof File) || file.size === 0) return { error: 'Choose a CSV file first.' };
  if (file.size > MAX_BYTES) return { error: 'That file is over 15 MB. Export a shorter date range.' };
  const text = await file.text();
  // NAB's daily transaction file (EB165) is fixed-width text, not CSV.
  const nab = looksLikeNabFile(text);
  if (!nab && !/\.csv$/i.test(file.name) && file.type !== 'text/csv') return { error: 'Please export the transactions as CSV (Excel and PDF files can’t be read yet).' };

  const parsed = nab
    ? { ...parseNabFile(text, s.clinic.timezone), missing: [] as string[] }
    : parsePaymentsCsv(text, s.clinic.timezone, readMapping(form));
  if (parsed.missing.length) {
    return { error: `Couldn’t find these columns: ${parsed.missing.join(', ')}. Pick them under “Check the columns” and try again.` };
  }
  if (!parsed.rows.length) {
    return { error: parsed.errors.length ? `No payments could be read (e.g. line ${parsed.errors[0].line}: ${parsed.errors[0].message}). Check the columns.` : 'No approved payments in that file.' };
  }
  const { ip } = await requestMeta();
  const stats = await tenantDb(s, async (db) => {
    const job = await db.one<{ id: string }>(
      `INSERT INTO import_jobs (clinic_id, user_id, kind, filename, errors) VALUES ($1, $2, 'payments', $3, $4) RETURNING id`,
      [s.clinic.id, s.user.id, file.name, JSON.stringify(parsed.errors.slice(0, 200))],
    );
    const stats = await recordPayments(db, s.clinic.id, parsed.rows, { provider: nab ? 'nab' : provider, via: nab ? 'file' : 'csv', importJobId: job!.id });
    await db.query('UPDATE import_jobs SET stats = $2 WHERE id = $1', [job!.id, { ...stats, provider, skipped: parsed.skipped }]);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'import.payments', entity: 'import_job', entityId: job!.id, detail: { ...stats, provider }, ip });
    return stats;
  });
  revalidatePath('/payments');
  revalidatePath('/dashboard');
  revalidatePath('/todo');
  const lines = [
    `${PROVIDER_INFO[provider].label}: read ${stats.rows} payments. ${stats.created} new${stats.duplicates ? `, ${stats.duplicates} already imported` : ''}.`,
    stats.created > 0 && `${stats.matched} matched to a client automatically, ${stats.unmatched} waiting for you below.`,
    stats.refunds > 0 && `${stats.refunds} ${stats.refunds === 1 ? 'refund' : 'refunds'} included.`,
    parsed.skipped > 0 && `${parsed.skipped} declined, voided or zero rows skipped.`,
    parsed.errors.length > 0 && `${parsed.errors.length} ${parsed.errors.length === 1 ? 'row' : 'rows'} couldn’t be read (e.g. line ${parsed.errors[0].line}: ${parsed.errors[0].message}).`,
  ].filter(Boolean);
  return { ok: lines.join('\n') };
}

function parseChoice(v: string): MatchChoice | null {
  if (v === 'ignore') return { kind: 'ignore' };
  if (v === 'clear') return { kind: 'clear' };
  const m = v.match(/^(booking|pack|client):(.+)$/);
  if (!m || !UUID.test(m[2])) return null;
  return { kind: m[1] as 'booking' | 'pack' | 'client', id: m[2] };
}

export async function matchPaymentAction(form: FormData): Promise<void> {
  const s = await requirePaymentsUser();
  const id = String(form.get('payment_id') ?? '');
  const choice = parseChoice(String(form.get('choice') ?? ''));
  if (!UUID.test(id) || !choice) return;
  await tenantDb(s, async (db) => {
    const ok = await matchPayment(db, s.clinic.id, id, choice, s.user.id);
    if (ok) await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'payment.matched', entity: 'payment', entityId: id, detail: { choice: choice.kind } });
  });
  revalidatePath('/payments');
  revalidatePath('/dashboard');
  revalidatePath('/todo');
}

// ───────────────────────── Live links ─────────────────────────

export async function disconnectSquareAction(): Promise<void> {
  const s = await requireClinicUser('settings.manage');
  const cfg = squareConfig();
  await tenantDb(s, async (db) => {
    if (cfg) {
      const token = await squareToken(db, cfg).catch(() => null);
      if (token) await revokeTokens(cfg, token).catch(() => undefined);
    }
    await markSquareDisconnected(db, null);
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'payment_link.disconnected', entity: 'integration', detail: { provider: 'square' } });
  });
  revalidatePath('/payments');
}

export async function syncNowAction(_prev: ActionResult, _form: FormData): Promise<ActionResult> {
  const s = await requirePaymentsUser();
  const cfg = squareConfig();
  const r = await tenantDb(s, async (db) => {
    const out: string[] = [];
    const sq = await loadSquareLink(db);
    if (sq?.status === 'connected' && cfg) {
      const st = await syncSquare(db, s.clinic.id, cfg);
      out.push(st ? `Square: ${st.created} new payment${st.created === 1 ? '' : 's'}.` : `Square: ${(await loadSquareLink(db))?.lastError ?? 'couldn’t sync'}.`);
    }
    const nab = await loadNabLink(db);
    if (nab?.status === 'connected') {
      const st = await syncNabFile(db, s.clinic.id, { tz: s.clinic.timezone });
      out.push(st ? `NAB: ${st.created} new payment${st.created === 1 ? '' : 's'}.` : `NAB: ${(await loadNabLink(db))?.lastError ?? 'couldn’t collect the file'}.`);
    }
    return out;
  });
  revalidatePath('/payments');
  return r.length ? { ok: r.join('\n') } : { error: 'No live links are connected yet.' };
}

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

export async function saveNabLinkAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireClinicUser('settings.manage');
  if (form.get('remove') === 'on') {
    await tenantDb(s, (db) => saveNabLink(db, s.clinic.id, null));
    revalidatePath('/payments');
    return { ok: 'NAB daily file switched off.' };
  }
  const host = String(form.get('host') ?? '').trim();
  const port = Number(String(form.get('port') ?? '22').trim() || '22');
  const username = String(form.get('username') ?? '').trim();
  const folder = String(form.get('folder') ?? '').trim() || '/';
  if (!HOST.test(host)) return { error: 'Enter the server name NAB gave you (for example sftp.example.com.au).' };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'The port should be a number, usually 22.' };
  if (!/^[\w.@-]{1,64}$/.test(username)) return { error: 'Enter the username NAB gave you.' };
  if (!/^\/?[\w ./-]{0,200}$/.test(folder) || folder.includes('..')) return { error: 'That folder doesn’t look right.' };
  const { ip } = await requestMeta();
  await tenantDb(s, async (db) => {
    await saveNabLink(db, s.clinic.id, { host, port, username, folder });
    await audit(db, { clinicId: s.clinic.id, userId: s.user.id, action: 'payment_link.connected', entity: 'integration', detail: { provider: 'nab_file', host }, ip });
  });
  revalidatePath('/payments');
  return { ok: 'Saved. Tendwise will collect NAB’s file every morning. Use “Check now” to try it straight away.' };
}
