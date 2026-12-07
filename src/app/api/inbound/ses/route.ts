import { NextResponse, type NextRequest } from 'next/server';
import { pool } from '@/lib/db';
import { processInboundEmail } from '@/lib/fresha/inbound';
import { inboundTokens, isAmazonSnsUrl, readSesNotification, verifySnsMessage, type SnsMessage } from '@/lib/inbound/ses';

/**
 * Amazon SES (Sydney) → SNS → here. One endpoint for every clinic: the clinic comes from the
 * recipient address bookings+<token>@INBOUND_EMAIL_DOMAIN. Switched off unless
 * SES_INBOUND_TOPIC_ARN is set, and only that topic is accepted.
 */
export async function POST(req: NextRequest) {
  const topic = process.env.SES_INBOUND_TOPIC_ARN;
  const domain = process.env.INBOUND_EMAIL_DOMAIN;
  if (!topic || !domain) return NextResponse.json({ error: 'not found' }, { status: 404 });

  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > 2_000_000) return NextResponse.json({ error: 'too large' }, { status: 413 });

  let m: SnsMessage;
  try {
    m = JSON.parse(await req.text());
  } catch {
    return NextResponse.json({ error: 'bad request' }, { status: 400 });
  }
  if (m?.TopicArn !== topic) return NextResponse.json({ error: 'wrong topic' }, { status: 403 });
  const bad = await verifySnsMessage(m);
  if (bad) return NextResponse.json({ error: bad }, { status: 403 });

  if (m.Type === 'SubscriptionConfirmation') {
    if (!isAmazonSnsUrl(m.SubscribeURL)) return NextResponse.json({ error: 'bad subscribe url' }, { status: 403 });
    const r = await fetch(m.SubscribeURL!, { redirect: 'error' });
    return NextResponse.json({ status: r.ok ? 'subscribed' : 'subscribe failed' }, { status: r.ok ? 200 : 502 });
  }
  if (m.Type !== 'Notification') return NextResponse.json({ status: 'ignored' });

  const mail = readSesNotification(m.Message);
  // Always 200 from here on: SNS would otherwise retry an email we can never read.
  if (!mail) return NextResponse.json({ status: 'ignored', reason: 'not an SES received notification' });
  if (mail.virus || mail.spam) return NextResponse.json({ status: 'ignored', reason: 'spam or virus' });
  if (!mail.raw) return NextResponse.json({ status: 'ignored', reason: 'no content (over 150 KB?)' });

  const results: string[] = [];
  for (const token of inboundTokens(mail.recipients, domain)) {
    const r = await pool().query<{ id: string | null }>('SELECT clinic_id_for_inbound_token($1) AS id', [token]);
    const clinicId = r.rows[0]?.id;
    if (!clinicId) continue;
    try {
      const { result, summary } = await processInboundEmail(clinicId, mail.raw);
      results.push(summary !== undefined ? (summary ? 'applied' : 'failed') : (result?.status ?? 'failed'));
    } catch {
      results.push('failed');
    }
  }
  return NextResponse.json({ status: results.length ? 'processed' : 'ignored', results });
}
