'use server';

import { after } from 'next/server';
import type { ActionResult } from '@/components/ActionForm';
import { requestMeta } from '@/lib/auth/session';
import { withTenant } from '@/lib/db';
import { checkFormToken, saveEnquiry } from '@/lib/website/intake';
import { findWidget } from '@/lib/website/widget';
import { startEnquiryTextBack, systemDeps } from '@/lib/textback/engine';
import { reportError } from '@/lib/errors';

const str = (f: FormData, k: string) => String(f.get(k) ?? '');

/** The embedded enquiry form. No sign-in: the widget key picks the clinic. */
export async function sendEnquiryAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const w = await findWidget(str(form, 'key'));
  if (!w) return { error: 'This form is no longer active. Please contact the clinic directly.' };
  // Honeypot: hidden from people, filled in by bots. Pretend it worked.
  if (str(form, 'website')) return { ok: 'Thanks! We’ll be in touch soon.' };
  const t = checkFormToken(w.widget_id, str(form, 't'));
  if (t === 'too_fast' || t === 'bad') return { ok: 'Thanks! We’ll be in touch soon.' };
  if (t === 'expired') return { error: 'This page has been open a while. Please refresh it and try again.' };

  const { ip } = await requestMeta();
  const res = await withTenant({ clinicId: w.clinic_id, userId: null }, (db) =>
    saveEnquiry(db, { clinicId: w.clinic_id, clinicName: w.clinic_name, widgetId: w.widget_id }, {
      firstName: str(form, 'first_name'), lastName: str(form, 'last_name'), phone: str(form, 'phone'), email: str(form, 'email'),
      interest: str(form, 'interest').slice(0, 100), heardFrom: str(form, 'heard_from'), message: str(form, 'message'), marketingConsent: form.get('marketing') === 'on',
      callConsent: form.get('ai_call') === 'on',
      smsConsent: form.get('sms_reply') === 'on',
      pageUrl: str(form, 'page') || null, referrer: str(form, 'ref') || null, ip,
    }),
  );
  if (!res.ok) return { error: res.error };
  // Text them back within seconds, after the form has answered (the AI may take a few seconds).
  if (form.get('sms_reply') === 'on') {
    const { clientId } = res;
    after(() => startEnquiryTextBack(w.clinic_id, clientId, systemDeps(w.clinic_id)).catch((e) => reportError(e, { where: 'text-back start', clinicId: w.clinic_id })));
  }
  return { ok: `Thanks, ${str(form, 'first_name').trim()}! ${w.clinic_name} will be in touch soon.` };
}
