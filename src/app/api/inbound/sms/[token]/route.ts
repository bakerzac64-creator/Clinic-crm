import { after, NextResponse, type NextRequest } from 'next/server';
import { runTurn, storeInbound, systemDeps } from '@/lib/textback/engine';
import { verifyWebhook } from '@/lib/textback/webhook';
import { reportError } from '@/lib/errors';

/**
 * Mobile Message “Inbound messages” webhook for one clinic: replies to the
 * clinic's dedicated number, and opt-outs. The text is stored before we answer
 * 200; the AI reply runs after the response so Mobile Message isn't kept waiting.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const v = await verifyWebhook({
    token, rawBody: await req.text(), timestamp: req.headers.get('x-mm-timestamp'), signature: req.headers.get('x-mm-signature'),
  });
  if (!v.ok) return NextResponse.json({ error: v.error }, { status: v.status });
  if (!v.event || v.event.kind === 'status') return NextResponse.json({ status: 'ignored' });
  const deps = systemDeps(v.clinicId);
  const step = await storeInbound(v.clinicId, v.event, deps);
  if (step.r === 'turn') {
    const { convId } = step;
    after(() => runTurn(v.clinicId, convId, deps).catch((e) => reportError(e, { where: 'text-back turn', clinicId: v.clinicId })));
    return NextResponse.json({ status: 'stored' });
  }
  return NextResponse.json({ status: step.r });
}
