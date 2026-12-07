import type { NextRequest } from 'next/server';
import { withTenant } from '@/lib/db';
import { saveVoicemail } from '@/lib/textback/missed';
import { HANGUP_TWIML, voiceUrls } from '@/lib/textback/voice';
import { twiml, verifyVoiceWebhook } from '@/lib/textback/voice-webhook';

/** Twilio <Record> action: the voicemail finished (or the caller hung up). */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const v = await verifyVoiceWebhook({ token, url: voiceUrls(token).recorded, rawBody: await req.text(), signature: req.headers.get('x-twilio-signature') });
  if (!v.ok) return new Response('', { status: v.status });
  const seconds = Number(v.params.RecordingDuration);
  if (v.params.CallSid && v.params.RecordingSid && seconds > 0) {
    await withTenant({ clinicId: v.clinicId, userId: null }, (db) =>
      saveVoicemail(db, v.clinicId, { callSid: v.params.CallSid, recordingSid: v.params.RecordingSid, seconds }));
  }
  return twiml(HANGUP_TWIML);
}
