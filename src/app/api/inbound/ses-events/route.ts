import { NextResponse, type NextRequest } from 'next/server';
import { withTenant } from '@/lib/db';
import { applySesEvent, parseSesEvent } from '@/lib/email/events';
import { isAmazonSnsUrl, verifySnsMessage, type SnsMessage } from '@/lib/inbound/ses';
import { reportError } from '@/lib/errors';

/**
 * Amazon SES sending events (bounces, complaints, deliveries) → SNS → here.
 * Switched off unless SES_EVENTS_TOPIC_ARN is set, and only that topic is
 * accepted; every message's Amazon signature is checked first.
 */
export async function POST(req: NextRequest) {
  const topic = process.env.SES_EVENTS_TOPIC_ARN;
  if (!topic) return NextResponse.json({ error: 'not found' }, { status: 404 });
  if (Number(req.headers.get('content-length') ?? 0) > 512_000) return NextResponse.json({ error: 'too large' }, { status: 413 });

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

  const ev = parseSesEvent(m.Message);
  if (!ev) return NextResponse.json({ status: 'ignored' });
  if (!ev.clinicId) return NextResponse.json({ status: 'ignored', reason: 'no clinic tag' });
  try {
    const r = await withTenant({ clinicId: ev.clinicId, userId: null }, (db) => applySesEvent(db, ev.clinicId!, ev));
    return NextResponse.json({ status: 'processed', kind: ev.kind, ...r });
  } catch (e) {
    await reportError(e, { where: 'SES email events' });
    // 500 so SNS retries a temporary database problem.
    return NextResponse.json({ status: 'error' }, { status: 500 });
  }
}
