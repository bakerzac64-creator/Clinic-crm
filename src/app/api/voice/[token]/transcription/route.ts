import type { NextRequest } from 'next/server';
import { withTenant } from '@/lib/db';
import { saveVoicemail } from '@/lib/textback/missed';
import { voiceUrls } from '@/lib/textback/voice';
import { verifyVoiceWebhook } from '@/lib/textback/voice-webhook';

/** Twilio transcribeCallback: the voicemail as text, a minute or so after the call. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const v = await verifyVoiceWebhook({ token, url: voiceUrls(token).transcription, rawBody: await req.text(), signature: req.headers.get('x-twilio-signature') });
  if (!v.ok) return new Response('', { status: v.status });
  if (v.params.CallSid && v.params.TranscriptionStatus === 'completed' && v.params.TranscriptionText) {
    await withTenant({ clinicId: v.clinicId, userId: null }, (db) =>
      saveVoicemail(db, v.clinicId, { callSid: v.params.CallSid, recordingSid: v.params.RecordingSid ?? null, transcript: v.params.TranscriptionText }));
  }
  return new Response('', { status: 204 });
}
