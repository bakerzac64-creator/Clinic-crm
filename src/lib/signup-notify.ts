import 'server-only';
import { withTenant } from './db';
import { planName } from './billing/plans';
import { sendStaffEmail } from './email/system';
import { createVerification, markVerified, verifyUrl } from './email-verify';
import { founderSignupEmail, welcomeEmail, type SignupInput } from './signup';
import { bookingSystemLabel, clinicTypeLabel, signupSourceLabel } from './terms';

/** Where new-signup alerts go. */
export const founderEmail = () => process.env.FOUNDER_NOTIFY_EMAIL?.trim() || 'zb@tendwise.com.au';

/** Emails the founder (so they can reach out) and welcomes the owner. */
export async function notifySignup(clinicId: string, userId: string, input: SignupInput) {
  const baseUrl = (process.env.APP_BASE_URL ?? '').replace(/\/$/, '');
  await withTenant({ clinicId, userId }, async (db) => {
    const sub = await db.one<{ trial_ends_at: Date }>('SELECT trial_ends_at FROM subscriptions WHERE clinic_id = $1', [clinicId]);
    const trialEnds = new Date(sub?.trial_ends_at ?? Date.now());
    const f = founderSignupEmail({
      input, clinicId, trialEnds, baseUrl,
      typeLabel: clinicTypeLabel(input.clinicType), bookingLabel: bookingSystemLabel(input.bookingSystem),
      sourceLabel: signupSourceLabel(input.source), planLabel: planName(input.plan),
    });
    const r1 = await sendStaffEmail(db, { clinicId, to: founderEmail(), subject: f.subject, body: f.body, fromName: 'Tendwise signups', replyTo: input.email, kind: 'signup_alert' });
    if (!r1.ok) console.error('signup alert not sent:', r1.error);
    // The welcome email carries the confirm-your-email link. With email in test mode
    // nothing can be delivered, so the address counts as confirmed (demo, local).
    const confirmUrl = verifyUrl(baseUrl, await createVerification(db, userId));
    const w = welcomeEmail({ input, trialEnds, baseUrl, confirmUrl });
    const r2 = await sendStaffEmail(db, { clinicId, to: input.email, subject: w.subject, body: w.body, fromName: 'Tendwise', replyTo: founderEmail(), kind: 'welcome' });
    if (!r2.ok) console.error('welcome email not sent:', r2.error);
    // Test mode (or a demo that only really emails some domains): the link can't arrive.
    else if (r2.test) await markVerified(db, userId);
  });
}
