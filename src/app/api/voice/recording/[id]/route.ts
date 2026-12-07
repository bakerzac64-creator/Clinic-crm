import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { twilioConfigured } from '@/lib/textback/voice';

/** Plays a voicemail to signed-in staff: fetched from Twilio with Tendwise's credentials, never a public link. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await requireClinicUser('clients.contact_details');
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id) || !twilioConfigured()) return new Response('Not found', { status: 404 });
  const row = await tenantDb(s, (db) => db.one<{ recording_sid: string | null }>(`SELECT recording_sid FROM missed_calls WHERE id = $1`, [id]));
  if (!row?.recording_sid || !/^RE[0-9a-f]{32}$/.test(row.recording_sid)) return new Response('Not found', { status: 404 });
  const sid = process.env.TWILIO_ACCOUNT_SID!;
  const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Recordings/${row.recording_sid}.mp3`, { headers: { Authorization: `Basic ${auth}` } });
  if (!res.ok || !res.body) return new Response('Recording not available', { status: 502 });
  return new Response(res.body, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, no-store' } });
}
