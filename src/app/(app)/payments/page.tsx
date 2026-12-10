import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime, money } from '@/lib/format';
import { PROVIDER_INFO, type PaymentProvider } from '@/lib/payments/providers';
import { loadTakings, loadUnmatched } from '@/lib/payments/record';
import { squareConfig } from '@/lib/payments/square';
import { loadSquareLink } from '@/lib/payments/square-link';
import { loadNabLink } from '@/lib/payments/nab-link';
import { ActionForm } from '@/components/ActionForm';
import { disconnectSquareAction, matchPaymentAction, saveNabLinkAction, syncNowAction } from './actions';
import { PaymentUpload } from './PaymentUpload';

export const dynamic = 'force-dynamic';

const MATCHED_LABEL: Record<string, string> = { auto: 'Auto', manual: 'Matched', ignored: 'Not a client' };

function card(type: string | null, last4: string | null) {
  return [type, last4 ? `••${last4}` : null].filter(Boolean).join(' ') || '—';
}

const SQUARE_NOTICE: Record<string, { cls: string; text: string }> = {
  connected: { cls: 'ok', text: 'Square is connected. Payments now arrive by themselves; the last 7 days were brought in.' },
  declined: { cls: 'warn', text: 'Square wasn’t connected: the request was declined in Square.' },
  expired: { cls: 'warn', text: 'That Square approval expired or came back to a different clinic. Please try again.' },
  in_use: { cls: 'error', text: 'That Square account is already connected to another clinic in Tendwise.' },
  failed: { cls: 'error', text: 'Square couldn’t be connected. Please try again in a minute.' },
  not_set_up: { cls: 'warn', text: 'The Square link isn’t switched on for Tendwise yet.' },
};

export default async function PaymentsPage({ searchParams }: { searchParams: Promise<{ square?: string }> }) {
  const s = await requireClinicUser('revenue.view');
  const q = await searchParams;
  const notice = q.square ? SQUARE_NOTICE[q.square] : undefined;
  const canManage = s.permissions.has('settings.manage');
  const squareReady = squareConfig() !== null;
  const nabKeyReady = Boolean(process.env.NAB_SFTP_PRIVATE_KEY);
  const tz = s.clinic.timezone;
  const canImport = s.permissions.has('import.run');
  const { takings, unmatched, recent, lastProvider, square, nab } = await tenantDb(s, async (db) => ({
    square: await loadSquareLink(db),
    nab: await loadNabLink(db),
    takings: await loadTakings(db, tz),
    unmatched: await loadUnmatched(db),
    recent: await db.query<{
      id: string; provider: PaymentProvider; paid_at: Date; amount_cents: number; kind: string; card_type: string | null; card_last4: string | null;
      matched: string | null; client_id: string | null; client_name: string | null; service: string | null; pack: string | null;
    }>(
      `SELECT p.id, p.provider, p.paid_at, p.amount_cents, p.kind, p.card_type, p.card_last4, p.matched, p.client_id,
              nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), '') AS client_name,
              sv.name AS service, pr.name AS pack
       FROM payments p LEFT JOIN clients c ON c.id = p.client_id
       LEFT JOIN bookings b ON b.id = p.booking_id LEFT JOIN services sv ON sv.id = b.service_id
       LEFT JOIN pack_purchases pp ON pp.id = p.pack_purchase_id LEFT JOIN pack_products pr ON pr.id = pp.pack_product_id
       WHERE p.matched IS NOT NULL ORDER BY p.paid_at DESC LIMIT 25`,
    ),
    lastProvider: (await db.one<{ provider: PaymentProvider }>(`SELECT provider FROM payments ORDER BY created_at DESC LIMIT 1`))?.provider ?? 'nab',
  }));
  const delta = takings.weekCents - takings.lastWeekCents;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Payments</h1>
          <p className="muted small">
            Card payments from your EFTPOS machine, matched to the client and appointment they paid for.
            {takings.lastPaymentAt ? ` Latest payment: ${dateTime(takings.lastPaymentAt, tz)}.` : ''}
          </p>
        </div>
      </div>

      {notice && <div className={`notice ${notice.cls}`}>{notice.text}</div>}

      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12 }}>
        <div className="card kpi"><div className="label">Today</div><div className="value">{money(takings.todayCents)}</div></div>
        <div className="card kpi">
          <div className="label">This week</div><div className="value">{money(takings.weekCents)}</div>
          <div className="delta">vs last week: <span className={delta > 0 ? 'up' : delta < 0 ? 'down' : ''}>{delta >= 0 ? '+' : '−'}{money(Math.abs(delta))}</span></div>
        </div>
        <div className="card kpi"><div className="label">This month</div><div className="value">{money(takings.monthCents)}</div></div>
        <div className="card kpi"><div className="label">Waiting to match</div><div className="value">{takings.unmatched}</div></div>
      </div>

      <div className="card table-wrap" style={{ marginTop: 14 }}>
        <h2>Payments to match</h2>
        {unmatched.length === 0 ? <p className="muted small">Nothing waiting. Every payment is matched to a client.</p> : (
          <>
            <p className="small muted">These couldn’t be matched for sure: no appointment at that price and time, or more than one. Pick the right one, or mark it as not a client payment (a gift voucher, a product sale).</p>
            <table>
              <thead><tr><th>When</th><th className="num">Amount</th><th>Card</th><th>Paid for</th></tr></thead>
              <tbody>
                {unmatched.map((p) => (
                  <tr key={p.id}>
                    <td>{dateTime(p.paid_at, tz)}<div className="small muted">{PROVIDER_INFO[p.provider].label}</div></td>
                    <td className="num">{money(p.amount_cents)}{p.kind === 'refund' && <div className="small muted">refund</div>}</td>
                    <td className="small">{card(p.card_type, p.card_last4)}</td>
                    <td>
                      <form action={matchPaymentAction} className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                        <input type="hidden" name="payment_id" value={p.id} />
                        <select name="choice" defaultValue={p.suggestions[0] ? `${p.suggestions[0].kind}:${p.suggestions[0].id}` : 'ignore'} style={{ minWidth: 260 }}>
                          {p.suggestions.map((c) => (
                            <option key={`${c.kind}:${c.id}`} value={`${c.kind}:${c.id}`}>
                              {c.clientName}, {c.label}, {new Intl.DateTimeFormat('en-AU', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(c.at)}
                              {c.priceCents !== null ? ` (${money(c.priceCents)})` : ''}{c.exact ? ' ✓ price matches' : ''}{c.paid ? ' · already paid' : ''}
                            </option>
                          ))}
                          <option value="ignore">Not a client payment</option>
                        </select>
                        <button type="submit" className="small">Save</button>
                      </form>
                      {p.suggestions.length === 0 && p.kind === 'payment' && <div className="small muted">No appointments near that time.</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>

      <div className="grid grid-2" style={{ marginTop: 14 }}>
        <div className="card">
          <h2>Upload a file</h2>
          {canImport ? (
            <>
              <p className="small muted">Only needed when your card machine can’t link automatically. Download your transactions as CSV (or NAB’s daily file) and drop it here. Overlapping date ranges are fine: payments already in Tendwise are skipped.</p>
              <PaymentUpload defaultProvider={lastProvider} />
            </>
          ) : <p className="small muted">Ask the clinic owner for permission to run imports.</p>}
        </div>
        <div className="card">
          <h2>Automatic links</h2>
          <p className="small muted">Connect once and payments arrive by themselves, with nothing to upload.</p>

          <h3 style={{ marginTop: 12 }}>Square</h3>
          {square?.status === 'connected' ? (
            <>
              <p className="small"><span className="badge">Connected</span> Payments arrive within seconds of the tap.
                {square.lastSyncAt ? ` Last checked ${dateTime(square.lastSyncAt, tz)}.` : ''}</p>
              {square.lastError && <p className="small notice warn">{square.lastError}</p>}
              {canManage && <form action={disconnectSquareAction}><button type="submit" className="small secondary">Disconnect Square</button></form>}
            </>
          ) : !squareReady ? (
            <p className="small muted">Coming soon: one click to connect Square.</p>
          ) : canManage ? (
            <>
              {square?.lastError && <p className="small notice warn">{square.lastError}</p>}
              <a className="btn" href="/api/payments/square/connect">Connect Square</a>
              <p className="small muted">You’ll sign in to Square and approve read-only access. Tendwise can see payments; it can never take or move money.</p>
            </>
          ) : <p className="small muted">Ask the clinic owner to connect Square.</p>}

          <h3 style={{ marginTop: 16 }}>NAB daily file</h3>
          {nab?.status === 'connected' && nab.settings ? (
            <>
              <p className="small"><span className="badge">On</span> NAB’s transaction file is collected every morning from {nab.settings.host}.
                {nab.lastSyncAt ? ` Last checked ${dateTime(nab.lastSyncAt, tz)}.` : ' Not checked yet.'}</p>
              {nab.lastError && <p className="small notice warn">{nab.lastError}</p>}
            </>
          ) : (
            <details className="small">
              <summary>How to set it up (needs NAB Connect)</summary>
              <ol>
                <li>Ask your NAB banker to switch on <strong>automated reporting</strong> in NAB Connect for your daily EFTPOS transaction file (EB165), delivered by SFTP. NAB says there’s no extra charge.</li>
                <li>Give them Tendwise’s public key and IP address below.</li>
                <li>When NAB confirms, enter the server details they send you here.</li>
              </ol>
              {nabKeyReady && process.env.NAB_SFTP_PUBLIC_KEY
                ? <p>Tendwise public key: <code style={{ wordBreak: 'break-all' }}>{process.env.NAB_SFTP_PUBLIC_KEY}</code></p>
                : <p className="muted">Tendwise’s key isn’t published yet. Your Tendwise contact will send it.</p>}
              {process.env.OUTBOUND_IPS && <p>Tendwise IP address: <code>{process.env.OUTBOUND_IPS}</code></p>}
            </details>
          )}
          {canManage && (
            <details className="small" style={{ marginTop: 6 }} open={false}>
              <summary>{nab?.status === 'connected' ? 'Change NAB server details' : 'Enter NAB’s server details'}</summary>
              <ActionForm action={saveNabLinkAction} submitLabel="Save" pendingLabel="Saving…">
                <div className="field"><label>Server</label><input name="host" defaultValue={nab?.settings?.host ?? ''} placeholder="from NAB’s confirmation" /></div>
                <div className="field"><label>Port</label><input name="port" defaultValue={String(nab?.settings?.port ?? 22)} /></div>
                <div className="field"><label>Username</label><input name="username" defaultValue={nab?.settings?.username ?? ''} /></div>
                <div className="field"><label>Folder</label><input name="folder" defaultValue={nab?.settings?.folder ?? '/'} /></div>
                {nab?.status === 'connected' && <div className="field"><label><input type="checkbox" name="remove" /> Switch the NAB file off</label></div>}
              </ActionForm>
            </details>
          )}

          {(square?.status === 'connected' || nab?.status === 'connected') && (
            <div style={{ marginTop: 12 }}>
              <ActionForm action={syncNowAction} submitLabel="Check now" pendingLabel="Checking…"><span /></ActionForm>
            </div>
          )}

          <h3 style={{ marginTop: 16 }}>Other providers</h3>
          <table className="small">
            <tbody>
              {(['stripe', 'tyro', 'westpac', 'zeller', 'fresha'] as PaymentProvider[]).map((p) => (
                <tr key={p}><td><strong>{PROVIDER_INFO[p].label}</strong></td><td>{PROVIDER_INFO[p].live}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card table-wrap" style={{ marginTop: 14 }}>
        <h2>Recent payments</h2>
        {recent.length === 0 ? <p className="muted small">No payments yet. Import your first export above.</p> : (
          <table>
            <thead><tr><th>When</th><th className="num">Amount</th><th>Card</th><th>Client</th><th>For</th><th></th></tr></thead>
            <tbody>
              {recent.map((p) => (
                <tr key={p.id}>
                  <td>{dateTime(p.paid_at, tz)}<div className="small muted">{PROVIDER_INFO[p.provider].label}</div></td>
                  <td className="num">{money(p.amount_cents)}</td>
                  <td className="small">{card(p.card_type, p.card_last4)}</td>
                  <td>{p.client_id ? <a href={`/clients/${p.client_id}`}>{p.client_name}</a> : <span className="muted">—</span>}</td>
                  <td className="small">{p.pack ? `${p.pack} (pack)` : p.service ?? (p.kind === 'refund' ? 'Refund' : '—')}
                    <div><span className={`badge ${p.matched === 'ignored' ? 'grey' : ''}`}>{MATCHED_LABEL[p.matched ?? ''] ?? ''}</span></div>
                  </td>
                  <td>
                    <form action={matchPaymentAction}>
                      <input type="hidden" name="payment_id" value={p.id} />
                      <input type="hidden" name="choice" value="clear" />
                      <button type="submit" className="small secondary" title="Move it back to Payments to match">Undo</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
