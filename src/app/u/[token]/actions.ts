'use server';

import { redirect } from 'next/navigation';
import { withTenant } from '@/lib/db';
import { readUnsubscribeToken, recordEmailOptIn, recordEmailOptOut } from '@/lib/email/unsubscribe';

/** Buttons on the email choices page. No login: the signed link is the proof. */
export async function emailChoiceAction(form: FormData) {
  const token = String(form.get('token') ?? '');
  const choice = String(form.get('choice') ?? '');
  const t = readUnsubscribeToken(token);
  if (!t) redirect(`/u/${encodeURIComponent(token)}`);
  await withTenant({ clinicId: t.clinicId, userId: null }, async (db) => {
    if (choice === 'marketing' || choice === 'all') {
      await recordEmailOptOut(db, { clinicId: t.clinicId, clientId: t.clientId, scope: choice, via: 'unsubscribe_link' });
    } else if (choice === 'resubscribe') {
      await recordEmailOptIn(db, { clinicId: t.clinicId, clientId: t.clientId });
    }
  });
  redirect(`/u/${token}?done=${encodeURIComponent(choice)}`);
}
