'use server';

import { redirect } from 'next/navigation';
import type { ActionResult } from '@/components/ActionForm';
import { createSession, requestMeta } from '@/lib/auth/session';
import { hashPassword } from '@/lib/crypto';
import { withTenant } from '@/lib/db';
import { createClinic, validateSignup } from '@/lib/signup';
import { notifySignup } from '@/lib/signup-notify';
import { reportError } from '@/lib/errors';
import { checkTurnstile } from '@/lib/turnstile';

/** At most 5 signups an hour from one address (on top of the database's global flood guard). */
const recent = new Map<string, number[]>();
function tooMany(ip: string | null): boolean {
  if (!ip) return false;
  const now = Date.now();
  const list = (recent.get(ip) ?? []).filter((t) => now - t < 3_600_000);
  recent.set(ip, list);
  return list.length >= 5;
}
const remember = (ip: string | null) => ip && recent.set(ip, [...(recent.get(ip) ?? []), Date.now()]);

export async function signupAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  // Bots fill every field; people never see this one.
  if (String(form.get('website') ?? '') !== '') return { error: 'Something went wrong. Please try again.' };
  const fields: Record<string, string> = {};
  for (const [k, v] of form.entries()) if (typeof v === 'string') fields[k] = v;
  const check = validateSignup(fields);
  if (!check.ok) return { error: check.error };

  const { ip } = await requestMeta();
  if (tooMany(ip)) return { error: 'Too many signups from here in the last hour. Try again later, or email hello@tendwise.com.au.' };
  // Last, so a typo in the form doesn't use up the one-time human check.
  const human = await checkTurnstile(String(form.get('cf-turnstile-response') ?? '') || null, ip);
  if (!human.ok) return { error: human.error };

  const hash = await hashPassword(check.input.password);
  let created: { clinicId: string; userId: string } | null;
  try {
    created = await withTenant({ clinicId: null, userId: null }, async (db) => {
      const r = await createClinic(db, check.input, hash, ip);
      if (!r) return null;
      const tokenHash = await createSession(db, r.userId, true);
      await db.query('UPDATE sessions SET active_clinic_id = $1 WHERE token_hash = $2', [r.clinicId, tokenHash]);
      return r;
    });
  } catch (e) {
    if (e instanceof Error && /signup_rate_limited/.test(e.message)) {
      return { error: 'We’re getting a lot of signups right now. Please try again in an hour, or email hello@tendwise.com.au.' };
    }
    throw e;
  }
  if (!created) {
    return { error: 'There’s already a Tendwise login with this email. Sign in instead.', link: { href: '/login', label: 'Sign in' } };
  }
  remember(ip);
  // Emails never hold up or undo the signup.
  await notifySignup(created.clinicId, created.userId, check.input).catch((e) => reportError(e, { where: 'signup notify', clinicId: created.clinicId }));
  // Owners need two-factor sign-in before anything else.
  redirect('/setup-2fa');
}
