/**
 * The clinic's own "getting started" list (dashboard), mirroring the founder
 * console's set-up dots so both sides talk about the same steps.
 */
import type { Db } from './db';

export interface SetupStep { key: string; label: string; href: string; done: boolean; hint: string }

export async function loadSetupSteps(db: Db, bookingSystem: string | null): Promise<SetupStep[]> {
  const r = await db.one<{ booking: boolean; team: boolean; form: boolean; texts: boolean; payments: boolean; email: boolean }>(
    `SELECT
       EXISTS (SELECT 1 FROM import_jobs) OR EXISTS (SELECT 1 FROM inbound_emails WHERE status <> 'failed') AS booking,
       (SELECT count(*) FROM memberships WHERE status IN ('active','invited')) > 1 OR EXISTS (SELECT 1 FROM invites) AS team,
       EXISTS (SELECT 1 FROM form_submissions) AS form,
       EXISTS (SELECT 1 FROM textback_settings WHERE enabled OR missed_calls_enabled) AS texts,
       EXISTS (SELECT 1 FROM integrations WHERE type IN ('square','stripe','tyro','zeller','linkly','nab_file') AND status = 'connected')
         OR EXISTS (SELECT 1 FROM payments) AS payments,
       EXISTS (SELECT 1 FROM email_settings) AS email`,
  );
  const fresha = bookingSystem === 'fresha';
  return [
    { key: 'booking', label: 'Bring in your bookings', href: '/import', done: !!r?.booking,
      hint: fresha ? 'Upload a Fresha export, then forward Fresha’s booking emails so new bookings arrive by themselves.' : 'Upload a client and appointment export from your booking system. We’ll help with the automatic link on your set-up call.' },
    { key: 'team', label: 'Invite your team', href: '/settings/staff', done: !!r?.team, hint: 'Each person gets their own login and role.' },
    { key: 'form', label: 'Add the enquiry form to your website', href: '/settings/website', done: !!r?.form, hint: 'One line of code, or send it to whoever looks after your site.' },
    { key: 'texts', label: 'Switch on AI text-back', href: '/text-back', done: !!r?.texts, hint: 'Replies to new enquiries and missed calls in minutes.' },
    { key: 'email', label: 'Set your email name and reply address', href: '/settings', done: !!r?.email, hint: 'So clients see your clinic’s name and replies come to you.' },
    { key: 'payments', label: 'Link your card payments', href: '/payments', done: !!r?.payments, hint: 'See takings next to appointments.' },
  ];
}
