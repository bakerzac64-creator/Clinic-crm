import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { RECIPES, effectiveRecipe, type AutomationSettings } from '@/lib/messaging/recipes';
import { smsSegments } from '@/lib/messaging/rules';
import { runNowAction, saveAutomationAction, saveBookingLinkAction } from './actions';

export const dynamic = 'force-dynamic';

export default async function AutomationsPage() {
  const s = await requireClinicUser('automations.edit');
  const { rows, usesFresha, bookingUrl, stats, waiting } = await tenantDb(s, async (db) => ({
    rows: await db.query<{ recipe_key: string; enabled: boolean; approval_mode: boolean; settings: AutomationSettings }>(
      'SELECT recipe_key, enabled, approval_mode, settings FROM automations',
    ),
    usesFresha: !!(await db.one(`SELECT 1 FROM integrations WHERE type = 'fresha'`)),
    bookingUrl: (await db.one<{ u: string | null }>(`SELECT brand->>'booking_url' AS u FROM clinics WHERE id = $1`, [s.clinic.id]))?.u ?? '',
    stats: await db.query<{ recipe_key: string; drafted: number; skipped: number }>(
      `SELECT a.recipe_key, count(*) FILTER (WHERE r.status <> 'skipped')::int AS drafted, count(*) FILTER (WHERE r.status = 'skipped')::int AS skipped
       FROM automation_runs r JOIN automations a ON a.id = r.automation_id
       WHERE r.created_at > now() - interval '30 days' GROUP BY a.recipe_key`,
    ),
    waiting: (await db.one<{ n: number }>(`SELECT count(*)::int AS n FROM messages WHERE status = 'pending_approval'`))?.n ?? 0,
  }));
  const byKey = new Map(rows.map((r) => [r.recipe_key, r]));
  const statByKey = new Map(stats.map((r) => [r.recipe_key, r]));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Automations</h1>
          <p className="muted small">
            Ready-made messages you can switch on. Each one checks consent first, never sends between 8 pm and 8 am,
            and sends at most one marketing message per person per week.
          </p>
        </div>
        <a className="btn" href="/messages">Waiting for approval ({waiting})</a>
      </div>

      <div className="notice warn">
        Sending isn’t connected yet, so nothing leaves the CRM. Approved messages wait in an outbox until an SMS and email
        provider is set up.
      </div>

      <div className="grid grid-2" style={{ marginBottom: 14 }}>
        <div className="card">
          <h3>Check for messages now</h3>
          <p className="small muted">This normally runs every few minutes by itself. Use it to see what would go out today.</p>
          <ActionForm action={runNowAction} submitLabel="Check now" pendingLabel="Checking…">{null}</ActionForm>
        </div>
        <div className="card">
          <h3>Your booking link</h3>
          <ActionForm action={saveBookingLinkAction} submitLabel="Save link" pendingLabel="Saving…">
            <div className="field">
              <label htmlFor="booking_url">Used for {'{booking_link}'} in messages</label>
              <input id="booking_url" name="booking_url" type="url" defaultValue={bookingUrl} placeholder="https://www.fresha.com/…" />
            </div>
          </ActionForm>
        </div>
      </div>

      <div className="stack">
        {RECIPES.map((base) => {
          const row = byKey.get(base.key);
          const r = effectiveRecipe(base, row?.settings);
          const before = base.defaultDelaysHours.every((d) => d < 0);
          const st = statByKey.get(base.key);
          const dup = usesFresha && base.freshaSendsThis;
          return (
            <div className="card" key={base.key} id={base.key}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <div>
                  <strong>{base.name}</strong>{' '}
                  {row?.enabled ? <span className="badge">On</span> : <span className="badge grey">Off</span>}{' '}
                  <span className="badge grey">{base.purpose === 'marketing' ? 'Marketing: needs consent' : 'Service message'}</span>{' '}
                  {dup && <span className="badge warn">Fresha already sends this</span>}
                  <div className="small muted">{base.when} Stops if: {base.stopsIf}</div>
                </div>
                {st && <span className="small muted">Last 30 days: {st.drafted} drafted, {st.skipped} skipped</span>}
              </div>
              {dup && (
                <p className="small" style={{ margin: '8px 0 0' }}>
                  Leave this off while Fresha sends its own version, or turn Fresha’s off first, so clients don’t get it twice.
                </p>
              )}
              <details style={{ marginTop: 10 }}>
                <summary className="small">Edit</summary>
                <div style={{ marginTop: 10 }}>
                  <ActionForm action={saveAutomationAction} submitLabel="Save" pendingLabel="Saving…">
                    <input type="hidden" name="recipe_key" value={base.key} />
                    <div className="row" style={{ marginBottom: 10 }}>
                      <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <input type="checkbox" name="enabled" defaultChecked={row?.enabled ?? false} /> Switched on
                      </label>
                      <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <input type="checkbox" name="approval_mode" defaultChecked={row?.approval_mode ?? true} /> I approve each message first
                      </label>
                    </div>
                    <div className="field">
                      <label htmlFor={`body-${base.key}`}>Message ({base.channel === 'sms' ? `SMS, about ${smsSegments(r.body)} part${smsSegments(r.body) > 1 ? 's' : ''}` : 'email'})</label>
                      <textarea id={`body-${base.key}`} name="body" rows={3} defaultValue={r.body} />
                      <div className="small muted">
                        Fill-ins: {'{first_name}'} {'{clinic_name}'} {'{service}'} {'{booking_time}'} {'{pack_credits}'} {'{pack_expiry}'} {'{booking_link}'} {'{review_link}'} {'{session_link}'} {'{parking}'}.
                        {base.purpose === 'marketing' && ' Your clinic name and “Reply STOP to opt out” are added if missing.'}
                      </div>
                    </div>
                    {base.emailFallback && (
                      <div className="field">
                        <label htmlFor={`subject-${base.key}`}>Email subject (used when there’s no mobile number)</label>
                        <input id={`subject-${base.key}`} name="subject" defaultValue={r.subject} />
                      </div>
                    )}
                    <div className="field">
                      <label htmlFor={`timing-${base.key}`}>Timing: hours {before ? 'before' : 'after'} (comma for more than one)</label>
                      <input id={`timing-${base.key}`} name="timing" defaultValue={r.delaysHours.map((d) => Math.abs(d)).join(', ')} />
                    </div>
                  </ActionForm>
                </div>
              </details>
            </div>
          );
        })}
      </div>
    </>
  );
}
