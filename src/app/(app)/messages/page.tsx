import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime } from '@/lib/format';
import { recipeByKey } from '@/lib/messaging/recipes';
import { approveAllAction, decideMessageAction } from './actions';

export const dynamic = 'force-dynamic';

type Row = {
  id: string; client_id: string; first_name: string; last_name: string | null; channel: string; purpose: string;
  body: string; subject: string | null; status: string; scheduled_for: Date | null; flags: string[];
  recipe_key: string | null; decided_at: Date | null; decided_by_name: string | null;
};

export default async function MessagesPage() {
  const s = await requireClinicUser('automations.edit');
  const tz = s.clinic.timezone;
  const { pending, outbox, skipped } = await tenantDb(s, async (db) => {
    const sel = `SELECT m.id, m.client_id, c.first_name, c.last_name, m.channel, m.purpose, m.body, m.subject, m.status,
                        m.scheduled_for, m.flags, a.recipe_key, m.decided_at, u.name AS decided_by_name
                 FROM messages m JOIN clients c ON c.id = m.client_id
                 LEFT JOIN automation_runs r ON r.id = m.automation_run_id LEFT JOIN automations a ON a.id = r.automation_id
                 LEFT JOIN users u ON u.id = m.decided_by`;
    return {
      pending: await db.query<Row>(`${sel} WHERE m.status = 'pending_approval' ORDER BY cardinality(m.flags) DESC, m.scheduled_for LIMIT 200`),
      outbox: await db.query<Row>(`${sel} WHERE m.status IN ('queued','rejected') AND m.direction = 'out' ORDER BY coalesce(m.decided_at, m.created_at) DESC LIMIT 50`),
      skipped: await db.query<{ recipe_key: string; reason: string; n: number }>(
        `SELECT a.recipe_key, r.skipped_reason AS reason, count(*)::int AS n
         FROM automation_runs r JOIN automations a ON a.id = r.automation_id
         WHERE r.status = 'skipped' AND r.created_at > now() - interval '7 days'
         GROUP BY 1, 2 ORDER BY n DESC LIMIT 20`,
      ),
    };
  });
  const who = (r: Row) => `${r.first_name}${r.last_name ? ' ' + r.last_name : ''}`;
  const recipe = (k: string | null) => (k ? recipeByKey(k)?.name ?? k : 'One-off');

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Messages</h1>
          <p className="muted small">Automations draft these. Nothing goes out until you approve it.</p>
        </div>
        <div className="row">
          <a className="btn secondary" href="/automations">Automations</a>
          {pending.some((p) => p.flags.length === 0) && (
            <form action={approveAllAction}><button type="submit">Approve all unflagged</button></form>
          )}
        </div>
      </div>
      <div className="notice warn">Sending isn’t connected yet. Approved messages wait in the outbox below.</div>

      <h3>Waiting for approval ({pending.length})</h3>
      {pending.length === 0 ? <p className="muted small">Nothing to approve.</p> : (
        <div className="stack" style={{ marginBottom: 18 }}>
          {pending.map((m) => (
            <div className="card" key={m.id}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <div className="small">
                  <a href={`/clients/${m.client_id}`}><strong>{who(m)}</strong></a> · {recipe(m.recipe_key)} ·{' '}
                  {m.channel.toUpperCase()} · {m.purpose === 'marketing' ? 'marketing' : 'service'} · goes {dateTime(m.scheduled_for, tz)}
                </div>
                <div className="row">
                  <form action={decideMessageAction}>
                    <input type="hidden" name="message_id" value={m.id} />
                    <input type="hidden" name="decision" value="approve" />
                    <button className="small" type="submit">Approve</button>
                  </form>
                  <form action={decideMessageAction}>
                    <input type="hidden" name="message_id" value={m.id} />
                    <input type="hidden" name="decision" value="reject" />
                    <button className="small secondary" type="submit">Don’t send</button>
                  </form>
                </div>
              </div>
              {m.flags.length > 0 && <div className="notice warn small" style={{ margin: '8px 0 0' }}>Check the wording: it {m.flags.join(', ')}.</div>}
              {m.subject && <div className="small" style={{ marginTop: 8 }}><strong>Subject:</strong> {m.subject}</div>}
              <p style={{ margin: '8px 0 0', whiteSpace: 'pre-wrap' }}>{m.body}</p>
            </div>
          ))}
        </div>
      )}

      <div className="grid grid-2">
        <div className="card table-wrap">
          <h3>Outbox</h3>
          {outbox.length === 0 ? <p className="muted small">Nothing yet.</p> : (
            <table>
              <thead><tr><th>Who</th><th>What</th><th>Status</th></tr></thead>
              <tbody>
                {outbox.map((m) => (
                  <tr key={m.id}>
                    <td><a href={`/clients/${m.client_id}`}>{who(m)}</a></td>
                    <td className="small">{recipe(m.recipe_key)} · {m.channel.toUpperCase()}</td>
                    <td className="small">
                      {m.status === 'queued'
                        ? <span className="badge">Approved, waiting to send</span>
                        : <span className="badge grey">Not sent</span>}
                      {m.decided_by_name && <div className="muted">{m.decided_by_name}, {dateTime(m.decided_at, tz)}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="card table-wrap">
          <h3>Skipped this week</h3>
          <p className="small muted">The rules stopped these. Nothing to do unless something looks wrong.</p>
          {skipped.length === 0 ? <p className="muted small">None.</p> : (
            <table>
              <thead><tr><th>Automation</th><th>Why</th><th className="num">People</th></tr></thead>
              <tbody>
                {skipped.map((k, i) => (
                  <tr key={i}><td>{recipe(k.recipe_key)}</td><td className="small">{k.reason}</td><td className="num">{k.n}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </>
  );
}
