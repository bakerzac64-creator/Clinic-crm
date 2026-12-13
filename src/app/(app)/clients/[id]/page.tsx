import { notFound } from 'next/navigation';
import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { terms as termsFor } from '@/lib/terms';
import { CALL_STATUS_LABELS, callStatus } from '@/lib/calls';
import { dateOnly, dateTime, fullName, mask, money } from '@/lib/format';
import { STAGE_LABELS, type LifecycleStage } from '@/lib/lifecycle';
import { recipeByKey } from '@/lib/messaging/recipes';
import { HEARD_FROM } from '@/lib/sources';
import { addLeadForClientAction, eraseClientAction, setCallConsentAction, setMarketingSmsConsentAction, updateClientAction } from '../actions';
import { setAiPausedAction, simulateClientTextAction, staffTextAction, stopTextsAction } from '../textback-actions';

export const dynamic = 'force-dynamic';

export default async function ClientPage({ params }: { params: Promise<{ id: string }> }) {
  const s = await requireClinicUser('clients.read');
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const canContact = s.permissions.has('clients.contact_details');
  const canWrite = s.permissions.has('clients.write');
  const tz = s.clinic.timezone;

  const data = await tenantDb(s, async (db) => {
    const client = await db.one<{
      id: string; first_name: string; last_name: string | null; phone: string | null; email: string | null;
      lifecycle_stage: LifecycleStage; source: string | null; referral_partner_id: string | null; tags: string[];
      notes: string | null; no_auto_text: boolean; last_visit_at: Date | null; phone_e164: string | null; created_at: Date; partner: string | null; source_system: string | null;
      email_invalid_at: Date | null; email_invalid_reason: string | null;
    }>(
      `SELECT c.*, rp.name AS partner FROM clients c LEFT JOIN referral_partners rp ON rp.id = c.referral_partner_id
       WHERE c.id = $1 AND c.deleted_at IS NULL`,
      [id],
    );
    if (!client) return null;
    const bookings = await db.query<{ id: string; starts_at: Date; status: string; service: string | null; resource: string | null; price_cents: number | null; pack: boolean; external_id: string | null }>(
      `SELECT b.id, b.starts_at, b.status, s.name AS service, r.name AS resource, b.price_cents,
              b.pack_purchase_id IS NOT NULL AS pack, b.external_id
       FROM bookings b LEFT JOIN services s ON s.id = b.service_id LEFT JOIN resources r ON r.id = b.resource_id
       WHERE b.client_id = $1 ORDER BY b.starts_at DESC LIMIT 100`,
      [id],
    );
    const packs = await db.query<{ id: string; name: string; purchased_at: Date; credits_total: number; credits_used: number; expires_at: Date | null; price_cents: number }>(
      `SELECT p.id, pp.name, p.purchased_at, p.credits_total, p.credits_used, p.expires_at, p.price_cents
       FROM pack_purchases p JOIN pack_products pp ON pp.id = p.pack_product_id WHERE p.client_id = $1 ORDER BY p.purchased_at DESC`,
      [id],
    );
    const payments = s.permissions.has('revenue.view') ? await db.query<{ id: string; paid_at: Date; amount_cents: number; card_type: string | null; card_last4: string | null; for_what: string | null }>(
      `SELECT p.id, p.paid_at, p.amount_cents, p.card_type, p.card_last4, coalesce(pr.name || ' (pack)', sv.name) AS for_what
       FROM payments p LEFT JOIN bookings b ON b.id = p.booking_id LEFT JOIN services sv ON sv.id = b.service_id
       LEFT JOIN pack_purchases pp ON pp.id = p.pack_purchase_id LEFT JOIN pack_products pr ON pr.id = pp.pack_product_id
       WHERE p.client_id = $1 ORDER BY p.paid_at DESC LIMIT 30`,
      [id],
    ) : null;
    const leads = await db.query<{ id: string; stage: string; source: string | null; created_at: Date }>(
      `SELECT l.id, ps.name AS stage, l.source, l.created_at FROM leads l JOIN pipeline_stages ps ON ps.id = l.pipeline_stage_id
       WHERE l.client_id = $1 ORDER BY l.created_at DESC`,
      [id],
    );
    const consents = await db.query<{ channel: string; purpose: string; status: string; captured_via: string; captured_at: Date; wording_shown: string | null }>(
      `SELECT DISTINCT ON (channel, purpose) channel, purpose, status, captured_via, captured_at, wording_shown
       FROM consents WHERE client_id = $1 ORDER BY channel, purpose, captured_at DESC, created_at DESC`,
      [id],
    );
    const partners = await db.query<{ id: string; name: string }>('SELECT id, name FROM referral_partners ORDER BY name');
    const messages = await db.query<{ id: string; channel: string; body: string; status: string; created_at: Date; recipe_key: string | null }>(
      `SELECT m.id, m.channel, m.body, m.status, m.created_at, a.recipe_key
       FROM messages m LEFT JOIN automation_runs r ON r.id = m.automation_run_id LEFT JOIN automations a ON a.id = r.automation_id
       WHERE m.client_id = $1 AND m.conversation_id IS NULL ORDER BY m.created_at DESC LIMIT 20`,
      [id],
    );
    const conversation = await db.one<{ id: string; status: 'ai' | 'handoff' | 'closed'; handoff_reason: string | null; ai_paused_until: Date | null; created_at: Date }>(
      `SELECT id, status, handoff_reason, ai_paused_until, created_at FROM conversations WHERE client_id = $1
       ORDER BY (status <> 'closed') DESC, created_at DESC LIMIT 1`,
      [id],
    );
    const texts = conversation ? await db.query<{ id: string; direction: 'in' | 'out'; body: string; status: string; author: string | null; flags: string[]; error: string | null; created_at: Date; staff: string | null }>(
      `SELECT m.id, m.direction, m.body, m.status, m.author, m.flags, m.error, m.created_at, u.name AS staff
       FROM messages m LEFT JOIN users u ON u.id = m.author_user_id
       WHERE m.conversation_id = $1 ORDER BY m.created_at, m.id`,
      [conversation.id],
    ) : [];
    const sms = await db.one<{ live: boolean; textback: boolean; opted_out: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM integrations WHERE type = 'mobile_message' AND status = 'connected') AS live,
              EXISTS (SELECT 1 FROM textback_settings WHERE enabled) AS textback,
              coalesce((SELECT status = 'withdrawn' FROM consents WHERE client_id = $1 AND channel = 'sms' AND purpose IN ('enquiry_sms','transactional')
                        ORDER BY captured_at DESC, created_at DESC LIMIT 1), false) AS opted_out`,
      [id],
    );
    const enquiries = await db.query<{ id: string; created_at: Date; interest: string | null; message: string | null; removed: boolean; page_url: string | null; utm_source: string | null }>(
      `SELECT id, created_at, payload->>'interest' AS interest, payload->>'message' AS message,
              coalesce((payload->>'message_removed')::boolean, false) AS removed, page_url, utm->>'utm_source' AS utm_source
       FROM form_submissions WHERE client_id = $1 ORDER BY created_at DESC LIMIT 10`,
      [id],
    );
    return { client, bookings, packs, payments, leads, consents, partners, messages, enquiries, conversation, texts, sms: sms! };
  });
  if (!data) notFound();
  const { client: c, bookings, packs, payments, leads, consents, partners, messages, enquiries, conversation: conv, texts, sms } = data;
  const aiPaused = !!conv?.ai_paused_until && new Date(conv.ai_paused_until) > new Date();
  const convBadge: [string, string] = !conv ? ['', ''] : conv.status === 'closed' ? ['Closed', 'grey'] : conv.status === 'handoff' ? ['Needs a person', 'warn'] : aiPaused ? ['AI paused', 'grey'] : ['AI answering', ''];
  const textMeta = (t: (typeof texts)[number]) => {
    const who = t.direction === 'in' ? c.first_name : t.author === 'staff' ? (t.staff ?? 'Staff') : 'AI';
    const state = t.direction === 'in' ? (t.flags.includes('from_web_form') ? 'from the website form' : '')
      : t.status === 'rejected' ? (t.error ?? 'Not sent')
      : t.status === 'failed' ? `Failed: ${t.error ?? ''}`
      : t.flags.includes('test_mode') ? 'test only, not sent'
      : t.status === 'delivered' ? 'delivered' : t.status === 'sent' ? 'sent' : t.status;
    return `${who} · ${dateTime(t.created_at, tz)}${state ? ` · ${state}` : ''}`;
  };
  const MSG_STATUS: Record<string, string> = {
    pending_approval: 'Waiting for approval', queued: 'Approved, waiting to send', rejected: 'Not sent',
    sent: 'Sent', delivered: 'Delivered', failed: 'Failed', received: 'Reply',
  };
  const call = consents.find((x) => x.channel === 'phone' && x.purpose === 'enquiry_call');
  const callNow = callStatus(call, !!c.phone_e164);
  const show = (v: string | null) => (canContact ? (v ?? '—') : mask(v));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{fullName(c)}</h1>
          <div className="row small">
            <span className="badge">{STAGE_LABELS[c.lifecycle_stage]}</span>
            <span className="muted">Client since {dateOnly(c.created_at, tz)}</span>
            {c.source_system && <span className="badge grey">Synced from {c.source_system}</span>}
          </div>
        </div>
        {s.permissions.has('leads.write') && (
          <form action={addLeadForClientAction}>
            <input type="hidden" name="client_id" value={c.id} />
            <button className="secondary" type="submit">Add to pipeline</button>
          </form>
        )}
      </div>

      <div className="grid grid-2">
        <div className="stack">
          <div className="card">
            <h3>Details</h3>
            {canWrite ? (
              <ActionForm action={updateClientAction} submitLabel="Save changes" pendingLabel="Saving…">
                <input type="hidden" name="id" value={c.id} />
                <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <div className="field"><label>First name</label><input name="first_name" defaultValue={c.first_name} required /></div>
                  <div className="field"><label>Last name</label><input name="last_name" defaultValue={c.last_name ?? ''} /></div>
                  {canContact ? (
                    <>
                      <div className="field"><label>Mobile</label><input name="phone" defaultValue={c.phone ?? ''} /></div>
                      <div className="field"><label>Email</label><input name="email" type="email" defaultValue={c.email ?? ''} /></div>
                    </>
                  ) : null}
                  <div className="field">
                    <label>How they heard about us</label>
                    <select name="source" defaultValue={c.source ?? ''}>
                      <option value="">Not asked yet</option>
                      {c.source && !(HEARD_FROM as readonly string[]).includes(c.source) && <option value={c.source}>{c.source}</option>}
                      {HEARD_FROM.map((o) => <option key={o}>{o}</option>)}
                    </select>
                  </div>
                  <div className="field">
                    <label>Referral partner</label>
                    <select name="referral_partner_id" defaultValue={c.referral_partner_id ?? ''}>
                      <option value="">None</option>
                      {partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </div>
                </div>
                <div className="field"><label>Tags (comma separated)</label><input name="tags" defaultValue={c.tags.join(', ')} /></div>
                <div className="field">
                  <label>Notes (non-clinical only)</label>
                  <textarea name="notes" defaultValue={c.notes ?? ''} />
                </div>
                <div className="field small"><label><input type="checkbox" name="confirm_notes" /> Save anyway if the notes are flagged (they’re not clinical)</label></div>
                <div className="field small"><label><input type="checkbox" name="no_auto_text" defaultChecked={c.no_auto_text} /> Never send them an automatic missed-call text (family, suppliers and so on)</label></div>
              </ActionForm>
            ) : (
              <table>
                <tbody>
                  <tr><td className="muted">Mobile</td><td>{show(c.phone)}</td></tr>
                  <tr><td className="muted">Email</td><td>{show(c.email)}{c.email_invalid_at && <> <span className="badge warn" title={c.email_invalid_reason ?? undefined}>Bounced: check address</span></>}</td></tr>
                  <tr><td className="muted">Source</td><td>{c.source ?? '—'}</td></tr>
                  <tr><td className="muted">Referral partner</td><td>{c.partner ?? '—'}</td></tr>
                  <tr><td className="muted">Tags</td><td>{c.tags.join(', ') || '—'}</td></tr>
                </tbody>
              </table>
            )}
          </div>

          <div className="card">
            <h3>Marketing consent</h3>
            {consents.filter((x) => x.purpose === 'marketing').length === 0 ? (
              <p className="muted small">No marketing consent recorded. Only booking reminders and other transactional messages can be sent.</p>
            ) : (
              <table>
                <tbody>
                  {consents.filter((x) => x.purpose === 'marketing').map((x) => (
                    <tr key={x.channel}>
                      <td>{x.channel.toUpperCase()}</td>
                      <td><span className={`badge ${x.status === 'granted' ? '' : 'grey'}`}>{x.status}</span></td>
                      <td className="muted small">{x.captured_via} · {dateOnly(x.captured_at, tz)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {canWrite && (
              <form action={setMarketingSmsConsentAction} className="row" style={{ gap: 6, marginTop: 8 }}>
                <input type="hidden" name="client_id" value={c.id} />
                {consents.find((x) => x.channel === 'sms' && x.purpose === 'marketing')?.status === 'granted'
                  ? <button className="small secondary" type="submit" name="granted" value="0">They don’t want offers by text</button>
                  : <button className="small secondary" type="submit" name="granted" value="1">They agreed to offers by text</button>}
              </form>
            )}
          </div>
        </div>

        <div className="stack">
          {(conv || sms.opted_out) && (
            <div className="card" id="texts">
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <h3 style={{ margin: 0 }}>Texts</h3>
                {conv && <span className={`badge ${convBadge[1]}`}>{convBadge[0]}</span>}
              </div>
              {sms.opted_out && <p className="small muted">They’ve opted out of texts. Nothing more will be sent.</p>}
              {conv?.status === 'handoff' && conv.handoff_reason && <div className="notice warn" style={{ marginTop: 8 }}>Over to your team: {conv.handoff_reason}</div>}
              {!sms.live && conv && <p className="small muted">Test mode: these texts weren’t really sent.</p>}
              <div className="thread" style={{ marginTop: 8 }}>
                {texts.map((t) => (
                  <div key={t.id} className={`bubble ${t.direction === 'in' ? 'in' : t.status === 'rejected' ? 'held' : 'out'}`}>
                    {t.body}
                    <span className="meta">{textMeta(t)}</span>
                  </div>
                ))}
              </div>
              {canWrite && conv && conv.status !== 'closed' && !sms.opted_out && (
                <div className="stack" style={{ gap: 8, marginTop: 10 }}>
                  <ActionForm action={staffTextAction} submitLabel="Send text" pendingLabel="Sending…">
                    <input type="hidden" name="conversation_id" value={conv.id} />
                    <input type="hidden" name="client_id" value={c.id} />
                    <div className="field"><textarea name="text" rows={2} maxLength={600} placeholder={`Reply to ${c.first_name} yourself (the AI then stays quiet for 24 hours)`} /></div>
                  </ActionForm>
                  <div className="row" style={{ gap: 6 }}>
                    <ActionForm action={setAiPausedAction} submitLabel={conv.status === 'handoff' || aiPaused ? 'Let the AI answer again' : 'Pause the AI'} pendingLabel="Saving…">
                      <input type="hidden" name="conversation_id" value={conv.id} />
                      <input type="hidden" name="client_id" value={c.id} />
                      <input type="hidden" name="paused" value={conv.status === 'handoff' || aiPaused ? '0' : '1'} />
                    </ActionForm>
                    <ActionForm action={stopTextsAction} submitLabel="They asked not to be texted" pendingLabel="Saving…">
                      <input type="hidden" name="client_id" value={c.id} />
                    </ActionForm>
                  </div>
                  {!sms.live && (
                    <details>
                      <summary className="small">Test: reply as {c.first_name}</summary>
                      <div style={{ marginTop: 6 }}>
                        <ActionForm action={simulateClientTextAction} submitLabel={`Send as ${c.first_name}`} pendingLabel="The AI is thinking…">
                          <input type="hidden" name="client_id" value={c.id} />
                          <div className="field"><input name="text" maxLength={600} placeholder="How much is a first session?" /></div>
                        </ActionForm>
                      </div>
                    </details>
                  )}
                </div>
              )}
            </div>
          )}
          <div className="card">
            <h3>Calls about their enquiry</h3>
            <p className="small">
              <span className={`badge ${callNow === 'can_call' ? '' : 'grey'}`}>{CALL_STATUS_LABELS[callNow]}</span>{' '}
              <span className="muted">
                {callNow === 'can_call' && 'They said yes to a call about their enquiry, which may be from an AI assistant.'}
                {callNow === 'no_mobile' && 'They said yes to a call, but there’s no valid mobile on file.'}
                {callNow === 'opted_out' && 'They asked not to be called. Nobody, person or AI, should call them.'}
                {callNow === 'not_asked' && 'No answer yet. Only call if they asked you to.'}
              </span>
            </p>
            {call && (
              <p className="small muted">
                {call.captured_via === 'form' ? 'Ticked on the website form' : call.captured_via === 'verbal' ? 'Told staff' : 'Recorded by staff'}
                {' '}on {dateTime(call.captured_at, tz)}{call.wording_shown ? <>: “{call.wording_shown}”</> : null}
              </p>
            )}
            {canWrite && (
              <form action={setCallConsentAction} className="row" style={{ gap: 6 }}>
                <input type="hidden" name="client_id" value={c.id} />
                {callNow !== 'opted_out'
                  ? <button className="small secondary" type="submit" name="granted" value="0">They asked not to be called</button>
                  : <button className="small secondary" type="submit" name="granted" value="1">They said calls are OK again</button>}
                {callNow === 'not_asked' && <button className="small secondary" type="submit" name="granted" value="1">They said a call is OK</button>}
              </form>
            )}
          </div>

          <div className="card">
            <h3>Packs</h3>
            {packs.length === 0 ? <p className="muted small">No packs.</p> : (
              <table>
                <thead><tr><th>Pack</th><th>Bought</th><th className="num">Credits left</th><th>Expires</th></tr></thead>
                <tbody>
                  {packs.map((p) => (
                    <tr key={p.id}>
                      <td>{p.name}</td>
                      <td>{dateOnly(p.purchased_at, tz)}</td>
                      <td className="num">{p.credits_total - p.credits_used} / {p.credits_total}</td>
                      <td>{dateOnly(p.expires_at, tz)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {payments && (
            <div className="card">
              <h3>Card payments</h3>
              {payments.length === 0 ? <p className="muted small">None matched yet. Imported payments are matched on the <a href="/payments">Payments</a> page.</p> : (
                <table>
                  <tbody>
                    {payments.map((p) => (
                      <tr key={p.id}>
                        <td>{dateOnly(p.paid_at, tz)}</td>
                        <td className="small">{p.for_what ?? (p.amount_cents < 0 ? 'Refund' : '—')}</td>
                        <td className="small muted">{[p.card_type, p.card_last4 ? `••${p.card_last4}` : null].filter(Boolean).join(' ')}</td>
                        <td className="num">{money(p.amount_cents)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {enquiries.length > 0 && (
            <div className="card">
              <h3>Website enquiries</h3>
              <div className="stack" style={{ gap: 10 }}>
                {enquiries.map((e) => (
                  <div key={e.id} className="small">
                    <div className="muted">
                      {dateTime(e.created_at, tz)}{e.interest ? ` · ${e.interest}` : ''}{e.utm_source ? ` · from ${e.utm_source}` : ''}
                    </div>
                    {e.message
                      ? <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>“{e.message}”</div>
                      : <div className="muted">{e.removed ? 'Their message looked like health details, so it wasn’t saved.' : 'No message.'}</div>}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="card">
            <h3>Pipeline</h3>
            {leads.length === 0 ? <p className="muted small">Not on the pipeline.</p> : (
              <table>
                <tbody>
                  {leads.map((l) => (
                    <tr key={l.id}><td><a href="/pipeline">{l.stage}</a></td><td className="muted">{l.source ?? '—'}</td><td>{dateOnly(l.created_at, tz)}</td></tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="card">
            <h3>Messages</h3>
            {messages.length === 0 ? <p className="muted small">No messages yet.</p> : (
              <div className="stack" style={{ gap: 8 }}>
                {messages.map((m) => (
                  <div key={m.id} className="small">
                    <div className="muted">
                      {dateTime(m.created_at, tz)} · {m.channel.toUpperCase()} · {m.recipe_key ? recipeByKey(m.recipe_key)?.name : 'One-off'} ·{' '}
                      <span className={`badge ${m.status === 'rejected' ? 'grey' : ''}`}>{MSG_STATUS[m.status] ?? m.status}</span>
                    </div>
                    <div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="card table-wrap">
            <h3>Bookings</h3>
            {bookings.length === 0 ? <p className="muted small">No bookings yet.</p> : (
              <table>
                <thead><tr><th>When</th><th>Service</th><th>{termsFor(s.clinic.spaceWord).Space}</th><th>Status</th><th className="num">Paid</th></tr></thead>
                <tbody>
                  {bookings.map((b) => (
                    <tr key={b.id}>
                      <td>{dateTime(b.starts_at, tz)}</td>
                      <td>{b.service ?? '—'}</td>
                      <td>{b.resource ?? '—'}</td>
                      <td><span className={`badge ${b.status === 'completed' ? '' : b.status === 'booked' ? 'warn' : 'grey'}`}>{b.status.replace('_', '-')}</span></td>
                      <td className="num">{b.pack ? 'Pack' : s.permissions.has('revenue.view') ? money(b.price_cents) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {s.permissions.has('settings.manage') && !s.support && (
            <details className="card">
              <summary><strong>Delete this client</strong> <span className="muted small">(if they ask you to remove their details)</span></summary>
              <p className="small">
                This wipes their name, mobile, email, notes, message wording, website answers, voicemails, feedback and
                testimonials, and stops anything being sent to them. Their past bookings and payments stay as
                “Deleted client”, so your numbers stay right. It can’t be undone.
              </p>
              <p className="small muted">
                Also delete them in your booking system. If they’re still there, imports won’t bring them back, but new
                bookings they make will add them again.
              </p>
              <ActionForm action={eraseClientAction} submitLabel="Delete this client for good" pendingLabel="Deleting…">
                <input type="hidden" name="id" value={c.id} />
                <label>Type DELETE to confirm<input name="confirm" autoComplete="off" required /></label>
              </ActionForm>
            </details>
          )}
        </div>
      </div>
    </>
  );
}
