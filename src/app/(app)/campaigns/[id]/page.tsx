import { notFound } from 'next/navigation';
import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime, money } from '@/lib/format';
import { AUDIENCE_LABELS, CAMPAIGN_SKIP_LABELS, DAY_CHOICES, describeAudience, PRICE_PER_CREDIT_CENTS, type AudienceKind, type CampaignSkip } from '@/lib/campaigns/audience';
import { loadCampaign, preview, results } from '@/lib/campaigns/engine';
import { smsSegments } from '@/lib/messaging/rules';
import { utcToZonedParts } from '@/lib/fresha/parse-utils';
import { cancelCampaignAction, saveCampaignAction, sendCampaignAction } from '../actions';

export const dynamic = 'force-dynamic';

const STATUS: Record<string, [string, string]> = {
  draft: ['Draft', 'grey'], scheduled: ['Scheduled', ''], sending: ['Sending', ''], sent: ['Sent', ''], cancelled: ['Cancelled', 'grey'],
};

const MSG_STATUS: Record<string, string> = { queued: 'Waiting', sent: 'Sent', delivered: 'Delivered', failed: 'Failed', rejected: 'Not sent' };

const pad = (n: number) => String(n).padStart(2, '0');

export default async function CampaignPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const s = await requireClinicUser('automations.edit');
  const tz = s.clinic.timezone;
  const data = await tenantDb(s, async (db) => {
    const c = await loadCampaign(db, id);
    if (!c) return null;
    return {
      c,
      services: await db.query<{ id: string; name: string }>(`SELECT id, name FROM services ORDER BY name`),
      p: c.status === 'draft' ? await preview(db, c) : null,
      res: c.status === 'draft' ? null : await results(db, id),
      recent: c.status === 'draft' ? [] : await db.query<{ client_id: string; first_name: string; status: string; error: string | null }>(
        `SELECT m.client_id, cl.first_name, m.status, m.error FROM messages m JOIN clients cl ON cl.id = m.client_id
         WHERE m.campaign_id = $1 ORDER BY (m.status = 'failed') DESC, cl.first_name LIMIT 100`, [id]),
    };
  });
  if (!data) notFound();
  const { c, services, p, res, recent } = data;
  const [label, tone] = STATUS[c.status];
  const serviceName = services.find((x) => x.id === c.audience.serviceId)?.name;
  const tomorrow9 = (() => {
    const z = utcToZonedParts(new Date(Date.now() + 86400e3), tz);
    return `${z.y}-${pad(z.m)}-${pad(z.d)}T09:00`;
  })();

  return (
    <>
      <div className="page-head">
        <div>
          <p className="small"><a href="/campaigns">← Text campaigns</a></p>
          <h1>{c.name} <span className={`badge ${tone}`}>{label}</span></h1>
          <p className="muted small">{describeAudience(c.audience, serviceName)}</p>
        </div>
      </div>

      {c.status === 'draft' && p && (
        <>
          {p.testMode && (
            <div className="notice warn">Test mode: Mobile Message isn’t connected, so sending only records the texts in the CRM. <a href="/text-back">Connect it</a>.</div>
          )}
          <div className="grid grid-2" style={{ marginBottom: 14 }}>
            <div className="card">
              <h3>1. Write it and choose who gets it</h3>
              <ActionForm action={saveCampaignAction} submitLabel="Save and check" pendingLabel="Saving…">
                <input type="hidden" name="id" value={c.id} />
                <div className="field">
                  <label htmlFor="name">Name (only your team sees this)</label>
                  <input id="name" name="name" defaultValue={c.name} maxLength={80} required />
                </div>
                <div className="field">
                  <label htmlFor="kind">Who</label>
                  <select id="kind" name="kind" defaultValue={c.audience.kind}>
                    {(Object.keys(AUDIENCE_LABELS) as AudienceKind[]).map((k) => <option key={k} value={k}>{AUDIENCE_LABELS[k]}</option>)}
                  </select>
                </div>
                <div className="row">
                  <div className="field">
                    <label htmlFor="days">Days (for “haven’t been in” and “came in recently”)</label>
                    <select id="days" name="days" defaultValue={String(c.audience.days ?? 60)}>
                      {DAY_CHOICES.map((d) => <option key={d} value={d}>{d} days</option>)}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="service_id">Service (for “had a particular service”)</label>
                    <select id="service_id" name="service_id" defaultValue={c.audience.serviceId ?? ''}>
                      <option value="">Choose…</option>
                      {services.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                    </select>
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="body">Message</label>
                  <textarea id="body" name="body" rows={4} maxLength={612} defaultValue={c.body} />
                  <p className="small muted">
                    You can use {'{first_name}'}, {'{clinic_name}'} and {'{booking_link}'}. We add your clinic’s name and
                    “Reply STOP to opt out” if they’re missing. 160 characters is one text.
                  </p>
                </div>
              </ActionForm>
            </div>

            <div className="card">
              <h3>2. Check it</h3>
              <p className="small muted">What {p.recipients[0]?.firstName ?? 'a client'} will get ({smsSegments(p.sample)} {smsSegments(p.sample) === 1 ? 'text' : 'texts'} each):</p>
              <p className="snippet" style={{ fontSize: 14, userSelect: 'text' }}>{p.sample}</p>
              {p.problems.map((x) => <div key={x} className="notice error small">{x}</div>)}
              <table>
                <tbody>
                  <tr><td>In this group</td><td className="num">{p.matched}</td></tr>
                  <tr><td><strong>Will get the text</strong></td><td className="num"><strong>{p.recipients.length}</strong></td></tr>
                  {(Object.entries(p.skipped) as [CampaignSkip, number][]).map(([k, n]) => (
                    <tr key={k}><td className="small muted">Left out: {CAMPAIGN_SKIP_LABELS[k]}</td><td className="num small muted">{n}</td></tr>
                  ))}
                  <tr><td>Texts used</td><td className="num">{p.credits}</td></tr>
                  <tr><td>Estimated cost</td><td className="num">{money(p.cents)}</td></tr>
                </tbody>
              </table>
              <p className="small muted">
                Estimate at Mobile Message’s {PRICE_PER_CREDIT_CENTS}c a text (ex GST); cheaper when you buy 1,000 or more. Mobile Message charges your own account.
              </p>
            </div>
          </div>

          <div className="card">
            <h3>3. Send</h3>
            <ActionForm action={sendCampaignAction} submitLabel={`Send to ${p.recipients.length} ${p.recipients.length === 1 ? 'person' : 'people'}`} pendingLabel="Queueing…">
              <input type="hidden" name="id" value={c.id} />
              <input type="hidden" name="expected" value={p.recipients.length} />
              <div className="field small">
                <label><input type="radio" name="when" value="now" defaultChecked /> Send now (or at 8 am if it’s after 8 pm)</label>
                <label><input type="radio" name="when" value="later" /> Send at this time:</label>
                <input type="datetime-local" name="send_at" defaultValue={tomorrow9} aria-label="Send at" style={{ maxWidth: 260, marginTop: 6 }} />
              </div>
              <div className="field small">
                <label>
                  <input type="checkbox" name="confirm" /> These {p.recipients.length} people agreed to get marketing texts from us, and the
                  message is accurate. Once sent, texts can’t be taken back.
                </label>
              </div>
            </ActionForm>
          </div>
        </>
      )}

      {c.status !== 'draft' && res && (
        <>
          <div className="grid grid-4" style={{ marginBottom: 14 }}>
            <div className="card kpi"><div className="label">Sent</div><div className="value">{res.sent}</div><div className="delta">of {c.recipient_count ?? 0}</div></div>
            <div className="card kpi"><div className="label">Delivered</div><div className="value">{res.delivered}</div><div className="delta">{res.failed} failed</div></div>
            <div className="card kpi"><div className="label">Replied</div><div className="value">{res.replies}</div><div className="delta">replies show on each client’s profile</div></div>
            <div className="card kpi"><div className="label">Opted out</div><div className="value">{res.optedOut}</div><div className="delta">replied STOP</div></div>
          </div>
          {res.testMode > 0 && <div className="notice warn">Sent in test mode: nothing left the CRM.</div>}
          {(c.status === 'scheduled' || c.status === 'sending') && (
            <div className="card" style={{ marginBottom: 14 }}>
              <p className="small">{res.queued} {res.queued === 1 ? 'text is' : 'texts are'} waiting to go at {dateTime(c.send_at, tz)} (never between 8 pm and 8 am).</p>
              <ActionForm action={cancelCampaignAction} submitLabel="Cancel the rest" pendingLabel="Cancelling…">
                <input type="hidden" name="id" value={c.id} />
              </ActionForm>
            </div>
          )}
          <div className="grid grid-2">
            <div className="card">
              <h3>Message</h3>
              <p style={{ whiteSpace: 'pre-wrap' }}>{c.body}</p>
              {Object.keys(c.skipped).length > 0 && (
                <>
                  <h3>Left out</h3>
                  <ul className="small">{Object.entries(c.skipped).map(([k, n]) => <li key={k}>{k}: {n}</li>)}</ul>
                </>
              )}
              <p className="small muted">Texts used: {c.credit_count ?? 0} (about {money((c.credit_count ?? 0) * PRICE_PER_CREDIT_CENTS)}).</p>
            </div>
            <div className="card table-wrap">
              <h3>People</h3>
              <table>
                <thead><tr><th>Who</th><th>Status</th></tr></thead>
                <tbody>
                  {recent.map((m) => (
                    <tr key={m.client_id}>
                      <td><a href={`/clients/${m.client_id}`}>{m.first_name}</a></td>
                      <td className="small">{MSG_STATUS[m.status] ?? m.status}{m.error ? ` · ${m.error}` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </>
  );
}
