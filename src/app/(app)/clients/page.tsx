import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateOnly, fullName, mask } from '@/lib/format';
import { STAGE_LABELS, type LifecycleStage } from '@/lib/lifecycle';
import { normalizeAuPhone } from '@/lib/phone';

export const dynamic = 'force-dynamic';

const PAGE = 50;

export default async function ClientsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const s = await requireClinicUser('clients.read');
  const sp = await searchParams;
  const q = (sp.q ?? '').trim();
  const stage = (sp.stage ?? '') as LifecycleStage | '';
  const page = Math.min(10_000, Math.max(1, Math.floor(Number(sp.page ?? 1)) || 1));
  const canContact = s.permissions.has('clients.contact_details');

  const { rows, total } = await tenantDb(s, async (db) => {
    const where = ['deleted_at IS NULL', 'merged_into_id IS NULL'];
    const params: unknown[] = [];
    if (q) {
      params.push(`%${q}%`);
      const nameMatch = `(first_name || ' ' || coalesce(last_name, '')) ILIKE $${params.length}`;
      if (canContact) {
        const phone = normalizeAuPhone(q);
        params.push(phone ?? '__none__');
        where.push(`(${nameMatch} OR email ILIKE $1 OR phone_e164 = $${params.length})`);
      } else {
        where.push(nameMatch);
      }
    }
    if (stage) {
      params.push(stage);
      where.push(`lifecycle_stage = $${params.length}`);
    }
    const w = where.join(' AND ');
    const total = (await db.one<{ n: number }>(`SELECT count(*) AS n FROM clients WHERE ${w}`, params))!.n;
    const rows = await db.query<{
      id: string; first_name: string; last_name: string | null; phone: string | null; email: string | null;
      lifecycle_stage: LifecycleStage; source: string | null; last_visit_at: Date | null; upcoming: number; credits_left: number;
    }>(
      `SELECT c.id, c.first_name, c.last_name, c.phone, c.email, c.lifecycle_stage, c.source, c.last_visit_at,
              (SELECT count(*) FROM bookings b WHERE b.client_id = c.id AND b.status = 'booked' AND b.starts_at > now()) AS upcoming,
              coalesce((SELECT sum(p.credits_total - p.credits_used) FROM pack_purchases p
                         WHERE p.client_id = c.id AND (p.expires_at IS NULL OR p.expires_at > now())), 0) AS credits_left
       FROM clients c WHERE ${w}
       ORDER BY c.last_visit_at DESC NULLS LAST, c.created_at DESC
       LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`,
      params,
    );
    return { rows, total };
  });

  const qs = (p: number) => `?${new URLSearchParams({ ...(q && { q }), ...(stage && { stage }), page: String(p) })}`;

  return (
    <>
      {sp.erased === '1' && <div className="notice ok">Client deleted. Their details are gone; their past bookings stay as “Deleted client”.</div>}
      <div className="page-head">
        <div>
          <h1>Clients</h1>
          <p className="muted small">{total} {total === 1 ? 'person' : 'people'}{!canContact && ' · contact details hidden for your role'}</p>
        </div>
        {s.permissions.has('clients.write') && <a className="btn" href="/clients/new">Add client</a>}
      </div>

      <form className="row" style={{ marginBottom: 14 }}>
        <input name="q" defaultValue={q} placeholder={canContact ? 'Search name, email or mobile' : 'Search name'} style={{ maxWidth: 320 }} />
        <select name="stage" defaultValue={stage} style={{ maxWidth: 180 }}>
          <option value="">All stages</option>
          {(Object.keys(STAGE_LABELS) as LifecycleStage[]).map((k) => (
            <option key={k} value={k}>{STAGE_LABELS[k]}</option>
          ))}
        </select>
        <button type="submit" className="secondary">Filter</button>
      </form>

      <div className="card table-wrap" style={{ padding: 0 }}>
        <table>
          <thead>
            <tr>
              <th>Name</th><th>Mobile</th><th>Email</th><th>Stage</th><th>Source</th><th>Last visit</th>
              <th className="num">Upcoming</th><th className="num">Pack credits</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id}>
                <td><a href={`/clients/${c.id}`}>{fullName(c)}</a></td>
                <td>{canContact ? (c.phone ?? '—') : mask(c.phone)}</td>
                <td>{canContact ? (c.email ?? '—') : mask(c.email)}</td>
                <td><span className={`badge ${c.lifecycle_stage === 'lapsed' ? 'warn' : c.lifecycle_stage === 'lost' ? 'grey' : ''}`}>{STAGE_LABELS[c.lifecycle_stage]}</span></td>
                <td className="muted">{c.source ?? '—'}</td>
                <td>{dateOnly(c.last_visit_at, s.clinic.timezone)}</td>
                <td className="num">{c.upcoming || ''}</td>
                <td className="num">{c.credits_left || ''}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr><td colSpan={8} className="muted">No clients match. Import your Fresha client list from <a href="/import">Fresha import</a>.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {total > PAGE && (
        <div className="row" style={{ marginTop: 12 }}>
          {page > 1 && <a href={qs(page - 1)}>← Previous</a>}
          <span className="muted small">Page {page} of {Math.ceil(total / PAGE)}</span>
          {page * PAGE < total && <a href={qs(page + 1)}>Next →</a>}
        </div>
      )}
    </>
  );
}
