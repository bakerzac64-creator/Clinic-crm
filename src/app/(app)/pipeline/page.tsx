import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { CALL_STATUS_LABELS, CALL_STATUS_SQL, type CallStatus } from '@/lib/calls';
import { fullName } from '@/lib/format';
import { moveLeadAction } from './actions';

export const dynamic = 'force-dynamic';

/** Characters of a note shown before “show more”. */
const NOTE_PREVIEW = 90;

function age(d: Date) {
  const days = Math.floor((Date.now() - new Date(d).getTime()) / 86_400_000);
  return days === 0 ? 'today' : days === 1 ? '1 day' : `${days} days`;
}

export default async function PipelinePage({ searchParams }: { searchParams: Promise<{ closed?: string; call?: string }> }) {
  const s = await requireClinicUser('leads.read');
  const sp = await searchParams;
  const showClosed = sp.closed === '1';
  const callOnly = sp.call === '1';
  const canWrite = s.permissions.has('leads.write');
  const canSeeContact = s.permissions.has('clients.contact_details');

  const { stages, leads } = await tenantDb(s, async (db) => {
    const stages = await db.query<{ id: string; name: string; position: number; is_won: boolean; is_lost: boolean }>(
      'SELECT id, name, position, is_won, is_lost FROM pipeline_stages ORDER BY position',
    );
    const leads = await db.query<{
      id: string; pipeline_stage_id: string; source: string | null; stage_changed_at: Date; created_at: Date;
      client_id: string; first_name: string; last_name: string | null; partner: string | null; lost_reason: string | null;
      phone: string | null; email: string | null; interest: string | null; note: string | null; note_removed: boolean;
      call_status: CallStatus;
    }>(
      // The note is their latest website message, or the client notes for leads added by hand.
      `SELECT l.id, l.pipeline_stage_id, l.source, l.stage_changed_at, l.created_at, l.lost_reason,
              c.id AS client_id, c.first_name, c.last_name, rp.name AS partner,
              CASE WHEN $2 THEN c.phone END AS phone, CASE WHEN $2 THEN c.email END AS email,
              fs.payload->>'interest' AS interest,
              coalesce(fs.payload->>'message', c.notes) AS note,
              coalesce((fs.payload->>'message_removed')::boolean, false) AS note_removed,
              ${CALL_STATUS_SQL} AS call_status
       FROM leads l JOIN clients c ON c.id = l.client_id
       LEFT JOIN referral_partners rp ON rp.id = c.referral_partner_id
       LEFT JOIN LATERAL (SELECT payload FROM form_submissions f WHERE f.client_id = c.id ORDER BY f.created_at DESC LIMIT 1) fs ON true
       JOIN pipeline_stages ps ON ps.id = l.pipeline_stage_id
       WHERE c.deleted_at IS NULL
         AND ($1 OR NOT (ps.is_won OR ps.is_lost) OR l.stage_changed_at > now() - interval '14 days')
         AND (NOT $3 OR ${CALL_STATUS_SQL} = 'can_call')
       ORDER BY l.stage_changed_at`,
      [showClosed, canSeeContact, callOnly],
    );
    return { stages, leads };
  });

  const link = (p: { closed?: boolean; call?: boolean }) => {
    const q = new URLSearchParams({ ...(p.closed && { closed: '1' }), ...(p.call && { call: '1' }) }).toString();
    return q ? `/pipeline?${q}` : '/pipeline';
  };
  const open = stages.filter((st) => !st.is_lost);
  const lost = stages.find((st) => st.is_lost);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Lead pipeline</h1>
          <p className="muted small">
            {showClosed ? 'Showing all leads.' : 'Won and lost leads drop off after 14 days.'}{' '}
            <a href={link({ closed: !showClosed, call: callOnly })}>{showClosed ? 'Hide old closed leads' : 'Show all'}</a>
          </p>
          <p className="muted small">
            {callOnly
              ? <>Showing only people who said yes to a call about their enquiry. <a href={link({ closed: showClosed })}>Show everyone</a></>
              : <a href={link({ closed: showClosed, call: true })}>Only people we can call</a>}
          </p>
        </div>
        {s.permissions.has('clients.write') && <a className="btn" href="/clients/new">Add enquiry</a>}
      </div>
      <div className="board">
        {[...open, ...(lost ? [lost] : [])].map((st) => {
          const items = leads.filter((l) => l.pipeline_stage_id === st.id);
          const idx = open.findIndex((o) => o.id === st.id);
          const prev = idx > 0 ? open[idx - 1] : null;
          const next = idx >= 0 && idx < open.length - 1 ? open[idx + 1] : null;
          return (
            <section className="column" key={st.id}>
              <h2>
                <span>{st.name}</span>
                <span className="badge grey">{items.length}</span>
              </h2>
              {items.map((l) => (
                <div className="lead-card" key={l.id}>
                  <div className="name"><a href={`/clients/${l.client_id}`}>{fullName(l)}</a></div>
                  <div className="small muted">
                    {l.partner ? `Referred by ${l.partner}` : (l.source ?? 'Unknown source')} · in stage {age(l.stage_changed_at)}
                  </div>
                  {l.call_status !== 'not_asked' && (
                    <div className="small">
                      <span
                        className={`badge ${l.call_status === 'can_call' ? '' : 'grey'}`}
                        title={l.call_status === 'can_call' ? 'Said yes to a call about their enquiry (may be from an AI assistant)' : undefined}
                      >{CALL_STATUS_LABELS[l.call_status]}</span>
                    </div>
                  )}
                  {l.lost_reason && <div className="small muted">Lost: {l.lost_reason}</div>}
                  {(l.phone || l.email) && (
                    <div className="lead-contact small">
                      {l.phone && <a href={`tel:${l.phone.replace(/\s+/g, '')}`}>{l.phone}</a>}
                      {l.email && <a href={`mailto:${l.email}`}>{l.email}</a>}
                    </div>
                  )}
                  {l.interest && <div className="small">Interested in {l.interest}</div>}
                  {l.note && (l.note.length > NOTE_PREVIEW ? (
                    <details className="lead-note small">
                      <summary>
                        <span className="when-closed">“{l.note.slice(0, NOTE_PREVIEW).trimEnd()}…” <span className="muted">more</span></span>
                        <span className="when-open muted">Hide</span>
                      </summary>
                      <p>“{l.note}”</p>
                    </details>
                  ) : <div className="lead-note small">“{l.note}”</div>)}
                  {l.note_removed && <div className="small muted">Their message looked like health details, so it wasn’t saved.</div>}
                  {canWrite && (
                    <div className="row" style={{ marginTop: 6, gap: 6 }}>
                      {prev && (
                        <form action={moveLeadAction}>
                          <input type="hidden" name="lead_id" value={l.id} />
                          <input type="hidden" name="stage_id" value={prev.id} />
                          <button className="small secondary" type="submit" title={`Back to ${prev.name}`}>←</button>
                        </form>
                      )}
                      {next && (
                        <form action={moveLeadAction}>
                          <input type="hidden" name="lead_id" value={l.id} />
                          <input type="hidden" name="stage_id" value={next.id} />
                          <button className="small" type="submit" title={`Move to ${next.name}`}>{next.name} →</button>
                        </form>
                      )}
                      {lost && !st.is_lost && !st.is_won && (
                        <form action={moveLeadAction}>
                          <input type="hidden" name="lead_id" value={l.id} />
                          <input type="hidden" name="stage_id" value={lost.id} />
                          <button className="small secondary" type="submit" title="Mark as lost">Lost</button>
                        </form>
                      )}
                      {st.is_lost && open[0] && (
                        <form action={moveLeadAction}>
                          <input type="hidden" name="lead_id" value={l.id} />
                          <input type="hidden" name="stage_id" value={open[0].id} />
                          <button className="small secondary" type="submit">Reopen</button>
                        </form>
                      )}
                    </div>
                  )}
                </div>
              ))}
              {items.length === 0 && <p className="small muted">Nothing here.</p>}
            </section>
          );
        })}
      </div>
    </>
  );
}
