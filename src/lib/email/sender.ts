/**
 * Sending email through Amazon SES in Sydney (ap-southeast-2), from Tendwise's
 * own verified domain. Tendwise holds one SES account for every clinic; each
 * clinic gets its own from-name and Reply-To.
 *
 * Live when EMAIL_FROM_ADDRESS is set and AWS credentials are available
 * (AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY for the send-only IAM user, or
 * SES_USE_ROLE=1 when running on AWS with a task role). Otherwise test mode:
 * nothing leaves the CRM and a one-line note is logged (no addresses or wording).
 */
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';

export const SES_REGION_DEFAULT = 'ap-southeast-2';

export type EmailSendResult =
  | { ok: true; providerId: string; test: boolean }
  | { ok: false; error: string };

export interface EmailSender {
  readonly test: boolean;
  /** The address emails come from, e.g. hello@tendwise.com.au. */
  readonly fromAddress: string;
  send(m: { to: string; raw: string; tags: Record<string, string> }): Promise<EmailSendResult>;
}

type Env = Record<string, string | undefined>;

export function emailConfig(env: Env = process.env) {
  const fromAddress = env.EMAIL_FROM_ADDRESS?.trim() || '';
  const hasCreds = !!(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) || env.SES_USE_ROLE === '1';
  return {
    live: !!fromAddress && hasCreds,
    fromAddress: fromAddress || 'no-reply@tendwise.com.au',
    region: env.SES_REGION?.trim() || SES_REGION_DEFAULT,
    configurationSet: env.SES_CONFIGURATION_SET?.trim() || null,
  };
}

/** SES tag values allow letters, digits, _ - . @ only. */
export function cleanTags(tags: Record<string, string>) {
  return Object.entries(tags)
    .filter(([k, v]) => /^[A-Za-z0-9_-]{1,64}$/.test(k) && /^[A-Za-z0-9_.@-]{1,256}$/.test(v))
    .map(([Name, Value]) => ({ Name, Value }));
}

/** Plain-English reasons for the SES errors people actually hit. */
export function explainSesError(e: { name?: string; message?: string }): string {
  const msg = e.message ?? '';
  if (/not verified/i.test(msg)) return 'Amazon SES is still in test mode (sandbox) and this address isn’t verified, so it can only send to verified addresses.';
  if (e.name === 'AccountSuspendedException' || e.name === 'SendingPausedException') return 'Amazon SES has paused sending for the account. Tendwise support needs to look at this.';
  if (e.name === 'TooManyRequestsException' || e.name === 'LimitExceededException' || /throttl|rate/i.test(msg)) return 'Amazon SES is busy (sending limit reached). It will try again on the next run.';
  if (e.name === 'MessageRejected') return `Amazon SES refused the email: ${msg.slice(0, 160)}`;
  if (/credential|signature|security token|AccessDenied|not authorized/i.test(`${e.name} ${msg}`)) return 'Amazon SES refused the sending key. Check the AWS access key in the hosting settings.';
  return `Couldn’t send through Amazon SES: ${msg.slice(0, 160) || e.name || 'unknown error'}`;
}

/** Errors worth leaving queued for the next run instead of marking failed. */
export function isRetryable(error: string): boolean {
  return /busy \(sending limit/.test(error);
}

export function sesSender(env: Env = process.env, client?: Pick<SESv2Client, 'send'>): EmailSender {
  const cfg = emailConfig(env);
  const ses = client ?? new SESv2Client({ region: cfg.region });
  return {
    test: false,
    fromAddress: cfg.fromAddress,
    async send({ to, raw, tags }) {
      try {
        const out = await ses.send(new SendEmailCommand({
          FromEmailAddress: cfg.fromAddress,
          Destination: { ToAddresses: [to] },
          Content: { Raw: { Data: Buffer.from(raw, 'utf8') } },
          ConfigurationSetName: cfg.configurationSet ?? undefined,
          EmailTags: cleanTags(tags),
        }));
        if (!out.MessageId) return { ok: false, error: 'Amazon SES didn’t return a message id.' };
        return { ok: true, providerId: out.MessageId, test: false };
      } catch (e) {
        return { ok: false, error: explainSesError(e as Error) };
      }
    },
  };
}

let seq = 0;
export function testEmailSender(env: Env = process.env, log: (line: string) => void = console.log): EmailSender {
  const cfg = emailConfig(env);
  return {
    test: true,
    fromAddress: cfg.fromAddress,
    async send({ raw, tags }) {
      const id = `test-email:${Date.now().toString(36)}-${(seq++).toString(36)}`;
      log(`[email test mode] not sent: ${tags.kind ?? 'email'} for clinic ${tags.clinic ?? '-'}, ${raw.length} bytes, id ${id}`);
      return { ok: true, providerId: id, test: true };
    },
  };
}

/** EMAIL_ONLY_TO_DOMAINS=tendwise.com.au,example.org → only these domains really get email (demo, staging). */
export function allowedDomains(env: Env = process.env): string[] | null {
  const list = (env.EMAIL_ONLY_TO_DOMAINS ?? '').split(',').map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  return list.length ? list : null;
}

export function recipientAllowed(to: string, domains: string[] | null): boolean {
  if (!domains) return true;
  const d = to.trim().toLowerCase().split('@')[1] ?? '';
  return domains.some((x) => d === x || d.endsWith(`.${x}`));
}

/**
 * SES when configured, otherwise test mode. With EMAIL_ONLY_TO_DOMAINS set, email
 * to any other domain stays in test mode, so a demo full of made-up addresses
 * can never send to them (or bounce and hurt the sending reputation).
 */
export function emailSender(env: Env = process.env): EmailSender {
  if (!emailConfig(env).live) return testEmailSender(env);
  const live = sesSender(env);
  const domains = allowedDomains(env);
  if (!domains) return live;
  const test = testEmailSender(env);
  return {
    test: false,
    fromAddress: live.fromAddress,
    send: (m) => (recipientAllowed(m.to, domains) ? live.send(m) : test.send(m)),
  };
}
