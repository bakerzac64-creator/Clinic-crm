/** Shared checks for Twilio voice webhooks: clinic by URL token, signature, form body. */
import { pool } from '../db';
import { twilioConfigured, verifyTwilioSignature } from './voice';

export type VoiceRequest = { token: string; url: string; rawBody: string; signature: string | null };
export type VoiceVerified = { ok: true; clinicId: string; params: Record<string, string> } | { ok: false; status: 401 | 404 | 413 | 503 };

export async function verifyVoiceWebhook(req: VoiceRequest, env: Record<string, string | undefined> = process.env): Promise<VoiceVerified> {
  if (!/^[0-9a-f]{32}$/.test(req.token)) return { ok: false, status: 404 };
  if (req.rawBody.length > 50_000) return { ok: false, status: 413 };
  if (!twilioConfigured(env)) return { ok: false, status: 503 };
  const params = Object.fromEntries(new URLSearchParams(req.rawBody));
  if (!verifyTwilioSignature({ authToken: env.TWILIO_AUTH_TOKEN!, url: req.url, params, signature: req.signature })) return { ok: false, status: 401 };
  // SECURITY DEFINER lookup: the app role can't read other clinics' rows.
  const r = await pool().query<{ id: string | null }>('SELECT clinic_id_for_voice_token($1) AS id', [req.token]);
  const clinicId = r.rows[0]?.id;
  if (!clinicId) return { ok: false, status: 404 };
  return { ok: true, clinicId, params };
}

export function twiml(body: string, status = 200) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/xml; charset=utf-8' } });
}
