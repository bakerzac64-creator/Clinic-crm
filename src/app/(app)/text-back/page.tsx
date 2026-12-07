import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime } from '@/lib/format';
import { textbackAiConfigured } from '@/lib/textback/ai';
import { hasPlaceholder, listFaqs } from '@/lib/textback/faq';
import { fmtNumber, NEW_CALLER_NAME, OUTCOME_LABELS, type MissedOutcome } from '@/lib/textback/missed';
import { loadSmsCredentials, webhookUrls } from '@/lib/textback/sms';
import { forwardingCodes, twilioConfigured, voiceUrls } from '@/lib/textback/voice';
import {
  addStarterFaqsAction, connectSmsAction, deleteFaqAction, disconnectSmsAction, saveFaqAction, saveMissedCallsAction, saveTextbackSettingsAction,
  sendTestSmsAction, simulateMissedCallAction,
} from './actions';

export const dynamic = 'force-dynamic';

export default async function TextBackPage() {
  const s = await requireClinicUser('settings.manage');
  const tz = s.clinic.timezone;
  const data = await tenantDb(s, async (db) => ({
    settings: await db.one<{ enabled: boolean; sign_off: string | null; hours_text: string | null; missed_calls_enabled: boolean; forward_number: string | null; voice_token: string | null }>(
      `SELECT enabled, sign_off, hours_text, missed_calls_enabled, forward_number, voice_token FROM textback_settings`),
    missed: await db.query<{ id: string; created_at: Date; from_e164: string | null; client_id: string | null; first_name: string | null; outcome: MissedOutcome; recording_sid: string | null; recording_seconds: number | null; voicemail_text: string | null }>(
      `SELECT m.id, m.created_at, m.from_e164, m.client_id, c.first_name, m.outcome, m.recording_sid, m.recording_seconds, m.voicemail_text
       FROM missed_calls m LEFT JOIN clients c ON c.id = m.client_id ORDER BY m.created_at DESC LIMIT 12`),
    bookingUrl: (await db.one<{ u: string | null }>(`SELECT nullif(brand->>'booking_url', '') AS u FROM clinics WHERE id = $1`, [s.clinic.id]))?.u ?? null,
    sms: await loadSmsCredentials(db),
    token: (await db.one<{ webhook_token: string | null }>(`SELECT webhook_token FROM integrations WHERE type = 'mobile_message'`))?.webhook_token ?? null,
    faqs: await listFaqs(db),
    stats: await db.one<{ conversations: number; handoffs: number; ai_texts: number; held: number }>(
      `SELECT (SELECT count(*)::int FROM conversations WHERE created_at > now() - interval '30 days') AS conversations,
              (SELECT count(*)::int FROM conversations WHERE status = 'handoff') AS handoffs,
              (SELECT count(*)::int FROM messages WHERE author = 'ai' AND status IN ('sent','delivered') AND created_at > now() - interval '30 days') AS ai_texts,
              (SELECT count(*)::int FROM messages WHERE author = 'ai' AND status = 'rejected' AND created_at > now() - interval '30 days') AS held`,
    ),
    recent: await db.query<{ id: string; client_id: string; first_name: string; status: string; handoff_reason: string | null; updated_at: Date; last_text: string | null }>(
      `SELECT cv.id, cv.client_id, c.first_name, cv.status, cv.handoff_reason, cv.updated_at,
              (SELECT body FROM messages m WHERE m.conversation_id = cv.id AND m.status <> 'rejected' ORDER BY created_at DESC LIMIT 1) AS last_text
       FROM conversations cv JOIN clients c ON c.id = cv.client_id ORDER BY cv.updated_at DESC LIMIT 15`,
    ),
  }));
  const { settings, bookingUrl, sms, token, faqs, stats, recent, missed } = data;
  const vUrls = settings?.voice_token ? voiceUrls(settings.voice_token) : null;
  const caught = missed.filter((m) => m.outcome === 'texted' || m.outcome === 'known').length;
  const twilio = twilioConfigured();
  const approved = faqs.filter((f) => f.approved_at).length;
  const urls = token ? webhookUrls(token) : null;
  const ai = textbackAiConfigured();
  const STATUS: Record<string, [string, string]> = { ai: ['AI answering', ''], handoff: ['Needs a person', 'warn'], closed: ['Closed', 'grey'] };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>AI text-back</h1>
          <p className="muted small">
            When someone enquires on your website and ticks “text me a reply”, or calls when you can’t answer, they get a text within seconds. The AI answers
            from the answers you approve below and sends your booking link. Anything about health, a complaint or a request
            for a person goes to your team as a to-do.
          </p>
        </div>
      </div>

      {!sms && (
        <div className="notice warn">
          Test mode: no texts are sent yet. Conversations still appear on each client’s page, where you can type a reply as the
          client to see what the AI says. Connect Mobile Message below to go live.
        </div>
      )}
      {!ai && <div className="notice warn">AI replies aren’t switched on for this server yet (ANTHROPIC_API_KEY), so the intro text goes out and every reply goes to your team.</div>}

      <div className="grid grid-2" style={{ marginBottom: 14 }}>
        <div className="card">
          <h3>Switch on</h3>
          <ActionForm action={saveTextbackSettingsAction} submitLabel="Save" pendingLabel="Saving…">
            <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 }}>
              <input type="checkbox" name="enabled" defaultChecked={settings?.enabled ?? false} />
              <span><strong>Text back new website enquiries</strong></span>
            </label>
            <div className="field">
              <label htmlFor="sign_off">How the texts introduce you</label>
              <input id="sign_off" name="sign_off" maxLength={80} defaultValue={settings?.sign_off ?? ''} placeholder={`the team at ${s.clinic.name}`} />
            </div>
            <div className="field">
              <label htmlFor="hours_text">Opening hours the AI can mention (optional)</label>
              <input id="hours_text" name="hours_text" maxLength={200} defaultValue={settings?.hours_text ?? ''} placeholder="Mon to Fri 7am to 6pm, Sat 8am to 12pm" />
            </div>
            <p className="small muted">
              Booking link: {bookingUrl ? <a href={bookingUrl}>{bookingUrl}</a> : <>not set. <a href="/automations">Add your booking link</a> so the AI can send it.</>}
            </p>
          </ActionForm>
        </div>

        <div className="card">
          <h3>Last 30 days</h3>
          <div className="row" style={{ gap: 24 }}>
            <div><div className="big">{stats?.conversations ?? 0}</div><div className="small muted">conversations</div></div>
            <div><div className="big">{stats?.ai_texts ?? 0}</div><div className="small muted">AI texts sent</div></div>
            <div><div className="big">{stats?.handoffs ?? 0}</div><div className="small muted">waiting for a person</div></div>
            <div><div className="big">{stats?.held ?? 0}</div><div className="small muted">AI drafts held back</div></div>
          </div>
          <p className="small muted" style={{ marginTop: 10 }}>Bookings won by text-back come in the next update.</p>
        </div>
      </div>

      <div className="grid grid-2" style={{ marginBottom: 14 }}>
        <div className="card" id="missed-calls">
          <h3>Missed calls</h3>
          <p className="small">
            When you can’t pick up, your phone forwards the call to your Tendwise number. The caller hears a short message, can leave a
            voicemail, and gets a text within seconds. Existing clients get a “we’ll call you back” text instead of the AI, and you get a to-do.
          </p>
          <ActionForm action={saveMissedCallsAction} submitLabel="Save" pendingLabel="Saving…">
            <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 }}>
              <input type="checkbox" name="missed_calls_enabled" defaultChecked={settings?.missed_calls_enabled ?? false} />
              <span><strong>Text back missed calls</strong></span>
            </label>
            <div className="field">
              <label htmlFor="forward_number">Your Tendwise number</label>
              <input id="forward_number" name="forward_number" defaultValue={settings?.forward_number?.replace(/^\+61/, '0') ?? ''} placeholder="07 3000 0000" />
              <div className="small muted">We set this number up for you. Calls forwarded to it count as missed.</div>
            </div>
          </ActionForm>
          {settings?.forward_number && (
            <div className="small" style={{ marginTop: 10 }}>
              <p style={{ marginBottom: 4 }}><strong>Set up forwarding on your mobile</strong> (Telstra, Optus and Vodafone): dial each code and press call.</p>
              <table>
                <tbody>
                  {forwardingCodes(settings.forward_number).map((f) => (
                    <tr key={f.code}><td>{f.label}</td><td><code>{f.code}</code></td></tr>
                  ))}
                </tbody>
              </table>
              <p className="muted">Using a landline or a phone system? Set “forward when busy or no answer” to your Tendwise number in its settings. Then ring yourself from another phone and don’t answer, to check it works.</p>
            </div>
          )}
          {vUrls && (
            <details style={{ marginTop: 8 }}>
              <summary className="small">For Tendwise: Twilio set-up</summary>
              <div className="small" style={{ marginTop: 6 }}>
                <div>A call comes in (POST): <code style={{ overflowWrap: 'anywhere' }}>{vUrls.incoming}</code></div>
                {!twilio && <div className="muted">TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN aren’t set on this server, so real calls are refused.</div>}
              </div>
            </details>
          )}
          {!sms && (
            <details style={{ marginTop: 8 }}>
              <summary className="small">Test: pretend you missed a call</summary>
              <div style={{ marginTop: 6 }}>
                <ActionForm action={simulateMissedCallAction} submitLabel="Log a test missed call" pendingLabel="Logging…">
                  <div className="field"><label>Caller’s number (blank = private number)</label><input name="from" type="tel" placeholder="0491 570 006" /></div>
                </ActionForm>
              </div>
            </details>
          )}
        </div>

        <div className="card table-wrap">
          <h3>Recent missed calls{missed.length ? ` (${caught} texted)` : ''}</h3>
          {missed.length === 0 ? <p className="small muted">None yet.</p> : (
            <table>
              <tbody>
                {missed.map((m) => (
                  <tr key={m.id}>
                    <td className="small muted" style={{ whiteSpace: 'nowrap' }}>{dateTime(m.created_at, tz)}</td>
                    <td>
                      {m.client_id ? <a href={`/clients/${m.client_id}#texts`}>{m.first_name && m.first_name !== NEW_CALLER_NAME ? m.first_name : (m.from_e164 ? fmtNumber(m.from_e164) : 'Caller')}</a>
                        : <span className="muted">{m.from_e164 ? fmtNumber(m.from_e164) : 'Private number'}</span>}
                      {' '}<span className={`badge ${m.outcome === 'texted' || m.outcome === 'known' ? '' : 'grey'}`}>{OUTCOME_LABELS[m.outcome]}</span>
                      {m.voicemail_text && <div className="small" style={{ overflowWrap: 'anywhere' }}>“{m.voicemail_text}”</div>}
                      {m.recording_sid && <div className="small"><a href={`/api/voice/recording/${m.id}`} target="_blank" rel="noopener">Play voicemail{m.recording_seconds ? ` (${m.recording_seconds}s)` : ''}</a></div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div className="page-head" style={{ marginBottom: 6 }}>
          <div>
            <h3 style={{ margin: 0 }}>Answers the AI can use ({approved} approved of {faqs.length})</h3>
            <p className="small muted" style={{ margin: '4px 0 0' }}>
              The AI only says what’s written here. Keep answers to facts: prices, times, what to bring, parking, policies.
              Don’t describe health results or who it helps: those questions go to your team.
            </p>
          </div>
          <ActionForm action={addStarterFaqsAction} submitLabel="Add starter questions" pendingLabel="Adding…"><span /></ActionForm>
        </div>
        <div className="stack" style={{ gap: 12 }}>
          {faqs.map((f) => (
            <details key={f.id} className="faq" open={!f.approved_at}>
              <summary>
                <span className={`badge ${f.approved_at ? '' : hasPlaceholder(f.answer) ? 'grey' : 'warn'}`}>
                  {f.approved_at ? 'Approved' : hasPlaceholder(f.answer) ? 'To fill in' : 'Not approved'}
                </span>{' '}
                <strong>{f.question}</strong>
              </summary>
              <div style={{ marginTop: 8 }}>
                <ActionForm action={saveFaqAction} submitLabel="Save" pendingLabel="Saving…">
                  <input type="hidden" name="id" value={f.id} />
                  <div className="field"><label>Question</label><input name="question" defaultValue={f.question} maxLength={200} /></div>
                  <div className="field"><label>Answer</label><textarea name="answer" defaultValue={f.answer} maxLength={600} rows={3} /></div>
                  <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
                    <input type="checkbox" name="approve" defaultChecked={!!f.approved_at} />
                    <span>Approved: the AI may text this answer{f.approved_at ? ` (since ${dateTime(f.approved_at, tz)})` : ''}</span>
                  </label>
                </ActionForm>
                <div style={{ marginTop: 6 }}>
                  <ActionForm action={deleteFaqAction} submitLabel="Delete this card" pendingLabel="Deleting…"><input type="hidden" name="id" value={f.id} /></ActionForm>
                </div>
              </div>
            </details>
          ))}
          <details className="faq" open={faqs.length === 0}>
            <summary><strong>Add a question</strong></summary>
            <div style={{ marginTop: 8 }}>
              <ActionForm action={saveFaqAction} submitLabel="Add" pendingLabel="Adding…">
                <div className="field"><label>Question</label><input name="question" maxLength={200} placeholder="Is there a student discount?" /></div>
                <div className="field"><label>Answer</label><textarea name="answer" maxLength={600} rows={3} /></div>
                <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
                  <input type="checkbox" name="approve" /><span>Approved: the AI may text this answer</span>
                </label>
              </ActionForm>
            </div>
          </details>
        </div>
      </div>

      <div className="grid grid-2" style={{ marginBottom: 14 }}>
        <div className="card">
          <h3>Mobile Message account</h3>
          {sms ? (
            <>
              <p className="small">Connected. Texts go from your dedicated number <strong>{sms.number}</strong>, and your account pays for them.
                {sms.signingSecret ? ' Webhooks are signed.' : ' Tip: add a webhook signing secret for extra safety.'}</p>
              {urls && (
                <div className="small">
                  <p style={{ marginBottom: 4 }}>Paste these into Mobile Message (Settings &gt; API &gt; Webhook URLs):</p>
                  <div>Inbound messages: <code style={{ overflowWrap: 'anywhere' }}>{urls.inbound}</code></div>
                  <div>Message status updates: <code style={{ overflowWrap: 'anywhere' }}>{urls.status}</code></div>
                </div>
              )}
              <div style={{ marginTop: 10 }}>
                <ActionForm action={sendTestSmsAction} submitLabel="Send me a test text" pendingLabel="Sending…">
                  <div className="field"><label>Your mobile</label><input name="to" type="tel" placeholder="0400 000 000" /></div>
                </ActionForm>
              </div>
              <details style={{ marginTop: 10 }}>
                <summary className="small">Change or disconnect</summary>
                <div style={{ marginTop: 8 }}><ActionForm action={disconnectSmsAction} submitLabel="Disconnect" pendingLabel="Disconnecting…"><span /></ActionForm></div>
              </details>
            </>
          ) : (
            <p className="small">
              Each clinic uses its own Mobile Message account, so you pay for your own texts (about 4c each, replies free).
              Sign up at mobilemessage.com.au, buy your first credits, then copy the API username and password from Settings &gt; API.
            </p>
          )}
          {!sms && (
            <ActionForm action={connectSmsAction} submitLabel="Connect" pendingLabel="Connecting…">
              <div className="field"><label>API username</label><input name="username" autoComplete="off" /></div>
              <div className="field"><label>API password</label><input name="password" type="password" autoComplete="new-password" /></div>
              <div className="field"><label>Your dedicated number</label><input name="number" placeholder="0400 000 010" /></div>
              <div className="field"><label>Webhook signing secret (optional)</label><input name="signing_secret" type="password" autoComplete="off" /></div>
            </ActionForm>
          )}
        </div>

        <div className="card table-wrap">
          <h3>Recent conversations</h3>
          {recent.length === 0 ? <p className="small muted">None yet.</p> : (
            <table>
              <tbody>
                {recent.map((r) => (
                  <tr key={r.id}>
                    <td><a href={`/clients/${r.client_id}#texts`}>{r.first_name}</a></td>
                    <td><span className={`badge ${STATUS[r.status]?.[1] ?? ''}`}>{STATUS[r.status]?.[0] ?? r.status}</span>{r.status === 'handoff' && r.handoff_reason ? <div className="small muted">{r.handoff_reason}</div> : null}</td>
                    <td className="small muted" style={{ maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.last_text ?? ''}</td>
                    <td className="small muted" style={{ whiteSpace: 'nowrap' }}>{dateTime(r.updated_at, tz)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </>
  );
}
