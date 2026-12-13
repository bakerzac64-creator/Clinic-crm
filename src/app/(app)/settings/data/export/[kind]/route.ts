import { NextResponse } from 'next/server';
import { audit } from '@/lib/audit';
import { getSession, mfaRequired, requestMeta, tenantDb } from '@/lib/auth/session';
import { EXPORT_KINDS, exportCsv, type ExportKind } from '@/lib/privacy';

/** Owner download of one kind of the clinic's data as CSV (Settings → Your data). */
export async function GET(_req: Request, { params }: { params: Promise<{ kind: string }> }) {
  const { kind } = await params;
  if (!EXPORT_KINDS.some((k) => k.kind === kind)) return NextResponse.json({ error: 'not found' }, { status: 404 });
  const s = await getSession();
  // Same checks as requireClinicUser('export.all'), answered as status codes rather than redirects.
  if (!s || (s.user.mfa_enabled && !s.mfaPassed) || !s.clinic || !s.role || s.support || !s.permissions.has('export.all') || (mfaRequired(s) && !s.user.mfa_enabled) || !s.user.email_verified) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }
  const { ip } = await requestMeta();
  const clinic = s.clinic;
  const csv = await tenantDb({ clinic, user: s.user }, async (db) => {
    const out = await exportCsv(db, kind as ExportKind);
    await audit(db, { clinicId: clinic.id, userId: s.user.id, action: 'export.run', entity: 'clinic', entityId: clinic.id, detail: { kind }, ip });
    return out;
  });
  const day = new Date().toISOString().slice(0, 10);
  return new NextResponse(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="tendwise-${kind}-${day}.csv"`,
      'Cache-Control': 'no-store',
    },
  });
}
