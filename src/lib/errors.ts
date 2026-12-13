/**
 * Error reporting: every server error becomes one JSON line in the log (which
 * CloudWatch can count and alarm on), and, when ERROR_ALERT_EMAIL is set and
 * email is connected, a short email to the founder, at most one every
 * ALERT_EVERY_MS per server so a burst doesn't flood the inbox.
 *
 * Reports never carry client data: only where it happened, the error's type
 * and code, and its message with email addresses, phone numbers and quoted
 * values blanked out. Postgres' `detail` (which can hold row values) is dropped.
 */
import { buildRawEmail } from './email/mime';
import { emailSender, type EmailSender } from './email/sender';

export const ALERT_EVERY_MS = 10 * 60_000;

export interface ErrorContext {
  /** Where: a route path, cron job or background task name. */
  where: string;
  /** Next.js error digest, shown to the person on the error page. */
  digest?: string;
  clinicId?: string | null;
}

/** Strips anything that could be a person's details from an error message. */
export function redact(message: string): string {
  return message
    .replace(/[^\s@"'<>()]+@[^\s@"'<>()]+\.[a-z]{2,}/gi, '[email]')
    .replace(/"[^"]*"|'[^']*'/g, '"…"')
    .replace(/\+?\d[\d\s-]{6,}\d/g, '[number]')
    .slice(0, 300);
}

export function describeError(e: unknown): { type: string; code: string | null; message: string } {
  const err = e as { name?: string; code?: unknown; message?: unknown } | null;
  return {
    type: (err && typeof err.name === 'string' && err.name) || typeof e,
    code: err && (typeof err.code === 'string' || typeof err.code === 'number') ? String(err.code) : null,
    message: redact(err && typeof err.message === 'string' ? err.message : String(e)),
  };
}

let lastAlertAt = 0;
let suppressed = 0;

/** Test hook. */
export function resetAlertThrottle() {
  lastAlertAt = 0;
  suppressed = 0;
}

export async function reportError(
  e: unknown,
  ctx: ErrorContext,
  opts: { env?: Record<string, string | undefined>; sender?: EmailSender; now?: number; log?: (line: string) => void } = {},
): Promise<'alerted' | 'throttled' | 'logged'> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const d = describeError(e);
  const line = JSON.stringify({ level: 'error', event: 'app_error', at: new Date(now).toISOString(), ...ctx, ...d });
  (opts.log ?? console.error)(line);

  const to = env.ERROR_ALERT_EMAIL?.trim();
  if (!to) return 'logged';
  if (now - lastAlertAt < ALERT_EVERY_MS) {
    suppressed++;
    return 'throttled';
  }
  const skipped = suppressed;
  lastAlertAt = now;
  suppressed = 0;
  try {
    const sender = opts.sender ?? emailSender();
    if (sender.test) return 'logged';
    const body = [
      `Something went wrong on ${env.APP_BASE_URL ?? 'the CRM'}.`,
      `Where: ${ctx.where}`,
      `What: ${d.type}${d.code ? ` (${d.code})` : ''}: ${d.message}`,
      ctx.digest ? `Reference: ${ctx.digest}` : '',
      ctx.clinicId ? `Clinic: ${ctx.clinicId}` : '',
      skipped ? `Plus ${skipped} more error(s) in the previous ${ALERT_EVERY_MS / 60_000} minutes (see the logs).` : '',
      'Further errors in the next 10 minutes are only in the logs.',
    ].filter(Boolean).join('\n');
    const raw = buildRawEmail({
      from: { name: 'Tendwise alerts', email: sender.fromAddress }, to, replyTo: null,
      subject: `Tendwise error: ${ctx.where}`.slice(0, 120), text: body, html: `<pre>${body.replace(/[<&]/g, (c) => (c === '<' ? '&lt;' : '&amp;'))}</pre>`,
    });
    const r = await sender.send({ to, raw, tags: { kind: 'error_alert' } });
    return r.ok ? 'alerted' : 'logged';
  } catch {
    return 'logged';
  }
}
