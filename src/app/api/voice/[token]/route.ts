import { after, type NextRequest } from 'next/server';
import { withTenant } from '@/lib/db';
import { deliver, loadSettings, systemDeps } from '@/lib/textback/engine';
import { decideMissedCall } from '@/lib/textback/missed';
import { greetingTwiml, voiceUrls } from '@/lib/textback/voice';
import { twiml, verifyVoiceWebhook } from '@/lib/textback/voice-webhook';
import { reportError } from '@/lib/errors';

/**
 * Twilio "A call comes in" webhook for one clinic's Tendwise number. Every call
 * here was forwarded because the clinic didn't answer. We decide who gets a text,
 * answer with a greeting and voicemail prompt, then send the text.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const urls = voiceUrls(token);
  const v = await verifyVoiceWebhook({ token, url: urls.incoming, rawBody: await req.text(), signature: req.headers.get('x-twilio-signature') });
  if (!v.ok) return new Response('', { status: v.status });
  const callSid = v.params.CallSid;
  if (!callSid) return new Response('', { status: 400 });

  const { decision, clinicName } = await withTenant({ clinicId: v.clinicId, userId: null }, async (db) => ({
    decision: await decideMissedCall(db, v.clinicId, { callSid, from: v.params.From ?? null }),
    clinicName: (await loadSettings(db))?.clinic_name ?? 'the clinic',
  }));
  if (decision.messageId) {
    const id = decision.messageId;
    after(() => deliver(id, systemDeps(v.clinicId)).catch((e) => reportError(e, { where: 'missed-call text', clinicId: v.clinicId })));
  }
  const texting = !!decision.messageId || (decision.duplicate && (decision.outcome === 'texted' || decision.outcome === 'known'));
  return twiml(greetingTwiml({ clinicName, texting, recordAction: urls.recorded, transcribeCallback: urls.transcription }));
}
