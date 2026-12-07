import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime } from '@/lib/format';
import { describeAudience, parseAudience } from '@/lib/campaigns/audience';
import { loadSmsCredentials } from '@/lib/textback/sms';
import { createCampaignAction } from './actions';

export const dynamic = 'force-dynamic';

const STATUS: Record<string, [string, string]> = {
  draft: ['Draft', 'grey'], scheduled: ['Scheduled', ''], sending: ['Sending', ''], sent: ['Sent', ''], cancelled: ['Cancelled', 'grey'],
};

export default async function CampaignsPage() {
  const s = await requireClinicUser('automations.edit');
  const tz = s.clinic.timezone;
  const { rows, connected, consented } = await tenantDb(s, async (db) => ({
    rows: await db.query<{ id: string; name: string; status: string; audience: unknown; send_at: Date | null; recipient_count: number | null; created_at: Date; delivered: number; sent: number }>(
      `SELECT c.id, c.name, c.status, c.audience, c.send_at, c.recipient_count, c.created_at,
              (SELECT count(*)::int FROM messages m WHERE m.campaign_id = c.id AND m.status = 'delivered') AS delivered,
              (SELECT count(*)::int FROM messages m WHERE m.campaign_id = c.id AND m.status IN ('sent','delivered')) AS sent
       FROM campaigns c ORDER BY c.created_at DESC LIMIT 50`),
    connected: !!(await loadSmsCredentials(db)),
    consented: (await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM clients c WHERE c.deleted_at IS NULL AND c.merged_into_id IS NULL
         AND (SELECT status FROM consents k WHERE k.client_id = c.id AND k.channel = 'sms' AND k.purpose = 'marketing'
              ORDER BY captured_at DESC, created_at DESC LIMIT 1) = 'granted'`))?.n ?? 0,
  }));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Text campaigns</h1>
          <p className="muted small">
            Send one text to a group of your clients, such as people you haven’t seen in a while. Only people who agreed to
            marketing texts get it, every text names your clinic and offers STOP, and nothing goes out between 8 pm and 8 am.
            Texts go from your own Mobile Message account, at about 4c each.
          </p>
        </div>
      </div>

      {!connected && (
        <div className="notice warn">
          Test mode: your Mobile Message account isn’t connected, so campaigns are recorded but nothing leaves the CRM.{' '}
          <a href="/text-back">Connect it on the AI text-back page</a>.
        </div>
      )}

      <div className="grid grid-2" style={{ marginBottom: 14 }}>
        <div className="card">
          <h3>New campaign</h3>
          <ActionForm action={createCampaignAction} submitLabel="Start writing" pendingLabel="Creating…">
            <div className="field">
              <label htmlFor="name">Name (only your team sees this)</label>
              <input id="name" name="name" maxLength={80} placeholder="December quiet days" required />
            </div>
          </ActionForm>
        </div>
        <div className="card">
          <h3>Who can be texted</h3>
          <p className="kpi"><span className="value">{consented}</span></p>
          <p className="small muted">
            clients have agreed to marketing texts. Consent comes from Fresha imports (if they opted in there), your website
            form, or a tick on the client’s profile when they tell you in person.
          </p>
        </div>
      </div>

      <div className="card table-wrap">
        <h3>Campaigns</h3>
        {rows.length === 0 ? <p className="muted small">None yet.</p> : (
          <table>
            <thead><tr><th>Name</th><th>Who</th><th>Status</th><th className="num">People</th><th className="num">Delivered</th></tr></thead>
            <tbody>
              {rows.map((c) => {
                const [label, tone] = STATUS[c.status] ?? [c.status, 'grey'];
                return (
                  <tr key={c.id}>
                    <td><a href={`/campaigns/${c.id}`}>{c.name}</a></td>
                    <td className="small">{describeAudience(parseAudience(c.audience))}</td>
                    <td className="small">
                      <span className={`badge ${tone}`}>{label}</span>
                      {c.send_at && c.status !== 'draft' && <div className="muted">{dateTime(c.send_at, tz)}</div>}
                    </td>
                    <td className="num">{c.recipient_count ?? '–'}</td>
                    <td className="num">{c.status === 'draft' ? '–' : `${c.delivered} of ${c.sent}`}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
