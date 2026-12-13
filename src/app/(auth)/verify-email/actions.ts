'use server';

import { redirect } from 'next/navigation';
import type { ActionResult } from '@/components/ActionForm';
import { requireSignedIn } from '@/lib/auth/session';
import { withAuthDb, withTenant } from '@/lib/db';
import { canResend, createVerification, markVerified, useVerificationToken, verifyUrl } from '@/lib/email-verify';
import { sendStaffEmail } from '@/lib/email/system';

/** The button on the link's page: confirms the address (a POST, so email scanners opening the link don't use it up). */
export async function confirmEmailAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const token = String(form.get('token') ?? '');
  const userId = await withAuthDb(null, (db) => useVerificationToken(db, token));
  if (!userId) return { error: 'This link has expired or was already used. Sign in and we’ll send you a new one.', link: { href: '/login', label: 'Sign in' } };
  redirect('/?verified=1');
}

/** "Send it again" on /verify-email, at most once a minute. */
export async function resendVerificationAction(_prev: ActionResult, _form: FormData): Promise<ActionResult> {
  const s = await requireSignedIn();
  if (s.user.email_verified) redirect('/');
  const baseUrl = (process.env.APP_BASE_URL ?? '').replace(/\/$/, '');
  return withTenant({ clinicId: s.clinic?.id ?? null, userId: s.user.id }, async (db) => {
    if (!(await canResend(db, s.user.id))) return { warning: 'We just sent one. Give it a minute, and check your junk folder.' };
    const url = verifyUrl(baseUrl, await createVerification(db, s.user.id));
    const r = await sendStaffEmail(db, {
      clinicId: s.clinic?.id ?? '', to: s.user.email, fromName: 'Tendwise', kind: 'verify_email',
      subject: 'Confirm your email for Tendwise',
      body: `Hi ${s.user.name.split(/\s+/)[0]},\n\nPlease confirm this is your email address (the link works for 3 days):\n${url}\n\nIf you didn’t sign up for Tendwise, you can ignore this email.\n\nTendwise`,
    });
    if (!r.ok) return { error: `We couldn’t send it: ${r.error}` };
    if (r.test) {
      await markVerified(db, s.user.id);
      redirect('/');
    }
    return { ok: `Sent to ${s.user.email}. It can take a minute; check your junk folder too.` };
  });
}
