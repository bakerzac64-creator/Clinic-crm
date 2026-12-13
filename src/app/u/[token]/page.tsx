import type { Metadata } from 'next';
import { withTenant } from '@/lib/db';
import { emailChoices, readUnsubscribeToken } from '@/lib/email/unsubscribe';
import { emailChoiceAction } from './actions';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Email choices', robots: { index: false, follow: false } };

/**
 * Where the unsubscribe link in every email goes. Opening the page changes
 * nothing (mail scanners open links); the person presses a button.
 */
export default async function EmailChoicesPage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ done?: string }> }) {
  const { token } = await params;
  const { done } = await searchParams;
  const t = readUnsubscribeToken(token);
  const info = t
    ? await withTenant({ clinicId: t.clinicId, userId: null }, async (db) => {
        const c = await db.one<{ name: string }>(`SELECT name FROM clinics WHERE id = app_clinic_id()`);
        const p = await db.one<{ id: string }>(`SELECT id FROM clients WHERE id = $1`, [t.clientId]);
        return c && p ? { clinic: c.name, ...(await emailChoices(db, t.clientId)) } : null;
      })
    : null;

  if (!info) {
    return (
      <div className="auth"><div className="card" style={{ maxWidth: 460 }}>
        <h1>This link doesn’t work</h1>
        <p>Please reply to the email and ask to be taken off the list, and we’ll do it straight away.</p>
      </div></div>
    );
  }

  const status = info.all ? 'You won’t get any more emails from us.' : info.marketing ? 'You won’t get offers or news by email. You’ll still get emails about your bookings.' : null;
  return (
    <div className="auth">
      <div className="card" style={{ maxWidth: 480 }}>
        <h1>Emails from {info.clinic}</h1>
        {done && status && <p className="badge" style={{ display: 'inline-block' }}>Done</p>}
        {status ? <p>{status}</p> : <p>Choose what you’d like to receive.</p>}

        {!info.marketing && !info.all && (
          <form action={emailChoiceAction} style={{ marginTop: 12 }}>
            <input type="hidden" name="token" value={token} />
            <input type="hidden" name="choice" value="marketing" />
            <button type="submit">Unsubscribe from offers and news</button>
          </form>
        )}
        {!info.all && (
          <form action={emailChoiceAction} style={{ marginTop: 12 }}>
            <input type="hidden" name="token" value={token} />
            <input type="hidden" name="choice" value="all" />
            <button type="submit" className="secondary">Stop all emails, including booking reminders</button>
          </form>
        )}
        {(info.marketing || info.all) && (
          <form action={emailChoiceAction} style={{ marginTop: 16 }}>
            <input type="hidden" name="token" value={token} />
            <input type="hidden" name="choice" value="resubscribe" />
            <button type="submit" className="secondary small">Changed your mind? Get emails again</button>
          </form>
        )}
        <p className="small muted" style={{ marginTop: 16 }}>Text messages are separate: reply STOP to any text to stop those.</p>
      </div>
    </div>
  );
}
