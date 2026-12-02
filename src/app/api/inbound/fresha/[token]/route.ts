import { NextResponse, type NextRequest } from 'next/server';
import { pool } from '@/lib/db';
import { processInboundEmail } from '@/lib/fresha/inbound';

/**
 * Receives Fresha booking-notification emails for one clinic.
 * The path token is the clinic's secret inbound token. Accepts either:
 *   - Content-Type: application/json  { subject, from, text, html }
 *     (e.g. an AWS SES receipt rule → Lambda that posts the parsed message), or
 *   - Content-Type: message/rfc822 or text/plain with the raw email source.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!/^[0-9a-f]{20,64}$/.test(token)) return NextResponse.json({ error: 'not found' }, { status: 404 });

  // SECURITY DEFINER lookup: the app role can't read other clinics' rows.
  const r = await pool().query<{ id: string | null }>('SELECT clinic_id_for_inbound_token($1) AS id', [token]);
  const clinicId = r.rows[0]?.id;
  if (!clinicId) return NextResponse.json({ error: 'not found' }, { status: 404 });

  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > 2_000_000) return NextResponse.json({ error: 'too large' }, { status: 413 });

  const ctype = req.headers.get('content-type') ?? '';
  const input = ctype.includes('application/json') ? await req.json() : await req.text();
  const { parsed, result, summary } = await processInboundEmail(clinicId, input);
  if (summary !== undefined) return NextResponse.json({ status: summary ? 'applied' : 'failed', kind: 'monthly_summary', month: summary?.month ?? null });
  // 200 even when we couldn't read it, so the mail relay doesn't retry forever; it's logged for the clinic.
  return NextResponse.json({ status: result?.status, kind: parsed?.kind, message: result?.message });
}
