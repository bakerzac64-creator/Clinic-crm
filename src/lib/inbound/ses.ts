/**
 * Receiving clinics' Fresha booking emails through Amazon SES in Sydney.
 *
 * Set-up (docs/deploy-aws.md): MX for INBOUND_EMAIL_DOMAIN → inbound-smtp.ap-southeast-2.amazonaws.com;
 * an SES receipt rule for that domain with an SNS action (Base64 encoding) on one topic; the topic
 * has an HTTPS subscription to POST /api/inbound/ses. Each SNS message is checked against Amazon's
 * signing certificate and the expected topic before anything is read.
 *
 * SES's SNS action carries the whole email, up to 150 KB. Fresha notifications are far smaller.
 */
import { createPublicKey, createVerify } from 'node:crypto';

export interface SnsMessage {
  Type: 'Notification' | 'SubscriptionConfirmation' | 'UnsubscribeConfirmation' | string;
  MessageId: string;
  TopicArn: string;
  Message: string;
  Timestamp: string;
  SignatureVersion: string;
  Signature: string;
  SigningCertURL: string;
  Subject?: string;
  SubscribeURL?: string;
  Token?: string;
}

/** Only Amazon's own SNS hosts may serve the signing certificate or the confirm link. */
export function isAmazonSnsUrl(u: string | undefined, path?: RegExp): boolean {
  if (!u) return false;
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && /^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname) && (!path || path.test(url.pathname));
  } catch {
    return false;
  }
}

export function snsStringToSign(m: SnsMessage): string {
  const keys = m.Type === 'Notification'
    ? ['Message', 'MessageId', ...(m.Subject !== undefined ? ['Subject'] : []), 'Timestamp', 'TopicArn', 'Type']
    : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  return keys.map((k) => `${k}\n${(m as unknown as Record<string, string>)[k] ?? ''}\n`).join('');
}

const certCache = new Map<string, string>();
async function fetchCert(url: string): Promise<string> {
  const hit = certCache.get(url);
  if (hit) return hit;
  const res = await fetch(url, { redirect: 'error' });
  if (!res.ok) throw new Error(`cert fetch ${res.status}`);
  const pem = await res.text();
  if (certCache.size > 20) certCache.clear();
  certCache.set(url, pem);
  return pem;
}

export type CertFetcher = (url: string) => Promise<string>;

/** Checks an SNS message's signature and age. Returns a reason when it fails. */
export async function verifySnsMessage(m: SnsMessage, getCert: CertFetcher = fetchCert, now = Date.now()): Promise<string | null> {
  if (!m || typeof m !== 'object' || !m.Signature || !m.TopicArn || !m.Type) return 'not an SNS message';
  if (!isAmazonSnsUrl(m.SigningCertURL, /\.pem$/)) return 'certificate not from Amazon SNS';
  const algo = m.SignatureVersion === '2' ? 'RSA-SHA256' : m.SignatureVersion === '1' ? 'RSA-SHA1' : null;
  if (!algo) return 'unknown signature version';
  const ts = Date.parse(m.Timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > 60 * 60 * 1000) return 'message too old';
  let key;
  try {
    key = createPublicKey(await getCert(m.SigningCertURL));
  } catch {
    return 'could not load the signing certificate';
  }
  const v = createVerify(algo);
  v.update(snsStringToSign(m), 'utf8');
  return v.verify(key, m.Signature, 'base64') ? null : 'bad signature';
}

export interface SesReceived {
  recipients: string[];
  raw: string | null;
  spam: boolean;
  virus: boolean;
  tooLarge: boolean;
}

/** Reads the SES "Received" notification inside an SNS message. */
export function readSesNotification(message: string): SesReceived | null {
  let n: {
    notificationType?: string;
    receipt?: { recipients?: string[]; spamVerdict?: { status?: string }; virusVerdict?: { status?: string }; action?: { encoding?: string } };
    mail?: { destination?: string[] };
    content?: string;
  };
  try {
    n = JSON.parse(message);
  } catch {
    return null;
  }
  if (n?.notificationType !== 'Received') return null;
  let raw = typeof n.content === 'string' ? n.content : null;
  if (raw && (n.receipt?.action?.encoding ?? '').toUpperCase() === 'BASE64') raw = Buffer.from(raw, 'base64').toString('utf8');
  return {
    recipients: n.receipt?.recipients ?? n.mail?.destination ?? [],
    raw,
    spam: n.receipt?.spamVerdict?.status === 'FAIL',
    virus: n.receipt?.virusVerdict?.status === 'FAIL',
    tooLarge: raw === null,
  };
}

/** bookings+<token>@<domain> → token (only for our inbound domain). */
export function inboundTokens(recipients: string[], domain: string): string[] {
  const d = domain.toLowerCase();
  const out = new Set<string>();
  for (const r of recipients) {
    const m = r.trim().toLowerCase().match(/^bookings\+([0-9a-f]{20,64})@(.+)$/);
    if (m && m[2] === d) out.add(m[1]);
  }
  return [...out];
}
