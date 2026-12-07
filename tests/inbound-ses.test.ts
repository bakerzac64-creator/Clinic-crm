import { createSign, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseFreshaBookingEmail, readInboundEmail } from '@/lib/fresha/email';
import { inboundTokens, isAmazonSnsUrl, readSesNotification, snsStringToSign, verifySnsMessage, type SnsMessage } from '@/lib/inbound/ses';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const certs = async () => pem;
const NOW = Date.parse('2026-12-07T06:00:00Z');
const TOKEN = 'a'.repeat(32);

function signed(m: Omit<SnsMessage, 'Signature' | 'SignatureVersion' | 'SigningCertURL'>, version = '2'): SnsMessage {
  const full = { ...m, SignatureVersion: version, SigningCertURL: 'https://sns.ap-southeast-2.amazonaws.com/SimpleNotificationService-abc.pem', Signature: '' } as SnsMessage;
  const s = createSign(version === '2' ? 'RSA-SHA256' : 'RSA-SHA1');
  s.update(snsStringToSign(full));
  full.Signature = s.sign(privateKey, 'base64');
  return full;
}

const raw = readFileSync(join(__dirname, 'fixtures', 'email-raw.eml'), 'utf8');
const sesMessage = JSON.stringify({
  notificationType: 'Received',
  mail: { destination: [`bookings+${TOKEN}@inbound.example.com.au`] },
  receipt: {
    recipients: [`bookings+${TOKEN}@inbound.example.com.au`, 'someone@else.com'],
    spamVerdict: { status: 'PASS' }, virusVerdict: { status: 'PASS' },
    action: { type: 'SNS', encoding: 'BASE64' },
  },
  content: Buffer.from(raw, 'utf8').toString('base64'),
});
const note = () => signed({
  Type: 'Notification', MessageId: 'm1', TopicArn: 'arn:aws:sns:ap-southeast-2:1:fresha-inbound', Message: sesMessage,
  Timestamp: '2026-12-07T05:59:00.000Z', Subject: 'Amazon SES Email Receipt Notification',
});

describe('SES → SNS inbound booking emails', () => {
  it('accepts a correctly signed SNS message (v1 and v2)', async () => {
    expect(await verifySnsMessage(note(), certs, NOW)).toBeNull();
    const v1 = signed({ Type: 'Notification', MessageId: 'm2', TopicArn: 't', Message: 'x', Timestamp: '2026-12-07T05:59:00.000Z' }, '1');
    expect(await verifySnsMessage(v1, certs, NOW)).toBeNull();
  });
  it('rejects tampered, stale or foreign-certificate messages', async () => {
    expect(await verifySnsMessage({ ...note(), Message: sesMessage.replace('PASS', 'FAIL') }, certs, NOW)).toBe('bad signature');
    expect(await verifySnsMessage(note(), certs, NOW + 2 * 3600_000)).toBe('message too old');
    expect(await verifySnsMessage({ ...note(), SigningCertURL: 'https://evil.example.com/x.pem' }, certs, NOW)).toMatch(/certificate/);
    expect(isAmazonSnsUrl('https://sns.ap-southeast-2.amazonaws.com.evil.com/x.pem')).toBe(false);
    expect(isAmazonSnsUrl('http://sns.ap-southeast-2.amazonaws.com/x.pem')).toBe(false);
  });
  it('signs subscription confirmations with SubscribeURL and Token', async () => {
    const m = signed({
      Type: 'SubscriptionConfirmation', MessageId: 'm3', TopicArn: 't', Message: 'confirm', Timestamp: '2026-12-07T05:59:00.000Z',
      SubscribeURL: 'https://sns.ap-southeast-2.amazonaws.com/?Action=ConfirmSubscription', Token: 'tok',
    });
    expect(await verifySnsMessage(m, certs, NOW)).toBeNull();
    expect(await verifySnsMessage({ ...m, SubscribeURL: 'https://evil.example.com/' }, certs, NOW)).toBe('bad signature');
  });
  it('reads the email and finds the clinic token from the recipient', () => {
    const mail = readSesNotification(note().Message)!;
    expect(mail).toMatchObject({ spam: false, virus: false, tooLarge: false });
    expect(inboundTokens(mail.recipients, 'inbound.example.com.au')).toEqual([TOKEN]);
    expect(inboundTokens([`bookings+${TOKEN}@other.com`], 'inbound.example.com.au')).toEqual([]);
    const parsed = parseFreshaBookingEmail(readInboundEmail(mail.raw!), 'Australia/Brisbane');
    expect(parsed.kind).not.toBe('unknown');
  });
  it('ignores non-receipt notifications', () => {
    expect(readSesNotification('{"notificationType":"Bounce"}')).toBeNull();
    expect(readSesNotification('not json')).toBeNull();
  });
});
