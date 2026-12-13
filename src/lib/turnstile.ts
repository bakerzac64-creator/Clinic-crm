/**
 * Cloudflare Turnstile: a free, mostly invisible "are you a person?" check on
 * the signup form. On when TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are set;
 * without them the form works as before (honeypot + rate limits only).
 * https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
 */
export const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

type Env = Record<string, string | undefined>;

export function turnstileSiteKey(env: Env = process.env): string | null {
  return env.TURNSTILE_SITE_KEY?.trim() && env.TURNSTILE_SECRET_KEY?.trim() ? env.TURNSTILE_SITE_KEY.trim() : null;
}

export type TurnstileResult = { ok: true; skipped?: boolean } | { ok: false; error: string };

export async function checkTurnstile(
  token: string | null, ip: string | null,
  opts: { env?: Env; fetcher?: typeof fetch } = {},
): Promise<TurnstileResult> {
  const env = opts.env ?? process.env;
  const secret = env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret || !turnstileSiteKey(env)) return { ok: true, skipped: true };
  if (!token) return { ok: false, error: 'Please wait for the “I’m human” check to finish, then try again.' };
  const body = new URLSearchParams({ secret, response: token.slice(0, 2048) });
  if (ip) body.set('remoteip', ip);
  try {
    const res = await (opts.fetcher ?? fetch)(VERIFY_URL, { method: 'POST', body, signal: AbortSignal.timeout(8000) });
    const j = (await res.json()) as { success?: boolean; 'error-codes'?: string[] };
    if (j.success) return { ok: true };
    return { ok: false, error: 'The “I’m human” check didn’t pass. Refresh the page and try again.' };
  } catch {
    // Cloudflare unreachable: let people through rather than block real signups (rate limits still apply).
    return { ok: true, skipped: true };
  }
}
