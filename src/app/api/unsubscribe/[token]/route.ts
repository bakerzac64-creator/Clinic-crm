import { NextResponse } from 'next/server';
import { withTenant } from '@/lib/db';
import { readUnsubscribeToken, recordEmailOptOut } from '@/lib/email/unsubscribe';

/**
 * One-click unsubscribe (RFC 8058): mail apps POST "List-Unsubscribe=One-Click"
 * here from the List-Unsubscribe header on offer emails. A GET (a person or a
 * link scanner) is sent to the choices page instead, which changes nothing.
 */
export async function POST(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const t = readUnsubscribeToken(token);
  if (!t) return NextResponse.json({ error: 'not found' }, { status: 404 });
  await withTenant({ clinicId: t.clinicId, userId: null }, (db) =>
    recordEmailOptOut(db, { clinicId: t.clinicId, clientId: t.clientId, scope: 'marketing', via: 'unsubscribe_link' }),
  );
  return NextResponse.json({ status: 'unsubscribed' });
}

export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return NextResponse.redirect(new URL(`/u/${encodeURIComponent(token)}`, req.url), 303);
}
