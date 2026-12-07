import { NextResponse, type NextRequest } from 'next/server';
import { applyStatus, verifyWebhook } from '@/lib/textback/webhook';

/** Mobile Message “Message status updates” webhook: sent, delivered or failed. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const v = await verifyWebhook({
    token, rawBody: await req.text(), timestamp: req.headers.get('x-mm-timestamp'), signature: req.headers.get('x-mm-signature'),
  });
  if (!v.ok) return NextResponse.json({ error: v.error }, { status: v.status });
  if (v.event?.kind !== 'status') return NextResponse.json({ status: 'ignored' });
  await applyStatus(v.clinicId, v.event);
  return NextResponse.json({ status: 'ok' });
}
