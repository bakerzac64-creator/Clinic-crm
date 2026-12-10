import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime, money } from '@/lib/format';
import { PROVIDER_INFO, type PaymentProvider } from '@/lib/payments/providers';
import { loadTakings, loadUnmatched } from '@/lib/payments/record';
import { matchPaymentAction } from './actions';
import { PaymentUpload } from './PaymentUpload';

export const dynamic = 'force-dynamic';

const MATCHED_LABEL: Record<string, string> = { auto: 'Auto', manual: 'Matched', ignored: 'Not a client' };

function card(type: string | null, last4: string | null) {
  return [type, last4 ? `••${last4}` : null].filter(Boolean).join(' ') || '—';
}

export default async function PaymentsPage() {
  const s = await requireClinicUser('revenue.view');
  const tz = s.clinic.timezone;
  const canImport = s.permissions.has('import.run');
  const { takings, unmatched, recent, lastProvider } = await tenantDb(s, async (db) => ({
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
          <h2>Import payments</h2>
          {canImport ? (
            <>
              <p className="small muted">Download your transactions as CSV from your bank or card machine provider, weekly or daily, and drop the file here. Overlapping date ranges are fine: payments already imported are skipped.</p>
              <PaymentUpload defaultProvider={lastProvider} />
            </>
          ) : <p className="small muted">Ask the clinic owner for permission to run imports.</p>}
        </div>
        <div className="card">
          <h2>Live links</h2>
          <p className="small muted">CSV import works for every card machine. Live links, where payments appear as soon as the card is tapped, are coming provider by provider:</p>
          <table className="small">
            <tbody>
              {(['square', 'stripe', 'tyro', 'nab', 'zeller', 'fresha'] as PaymentProvider[]).map((p) => (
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
