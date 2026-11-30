import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { dateTime } from '@/lib/format';

export const dynamic = 'force-dynamic';

export default async function AuditPage() {
  const s = await requireClinicUser('audit.view');
  const rows = await tenantDb(s, (db) =>
    db.query<{ id: number; at: Date; action: string; entity: string | null; entity_id: string | null; detail: Record<string, unknown>; ip: string | null; actor: string | null; actor_kind: string }>(
      `SELECT a.id, a.at, a.action, a.entity, a.entity_id, a.detail, a.ip, a.actor_kind, u.name AS actor
       FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id
       ORDER BY a.at DESC LIMIT 300`,
    ),
  );
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Audit log</h1>
          <p className="muted small">Append-only record of sign-ins, imports, record changes and access. The latest 300 events.</p>
        </div>
      </div>
      <div className="card table-wrap" style={{ padding: 0 }}>
        <table>
          <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Record</th><th>Detail</th><th>IP</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="small">{dateTime(r.at, s.clinic.timezone)}</td>
                <td>{r.actor ?? (r.actor_kind === 'system' ? 'System' : '—')}{r.actor_kind === 'support' && <span className="badge warn" style={{ marginLeft: 6 }}>support</span>}</td>
                <td><code>{r.action}</code></td>
                <td className="small">{r.entity === 'client' && r.entity_id ? <a href={`/clients/${r.entity_id}`}>client</a> : r.entity ?? ''}</td>
                <td className="small muted">{Object.keys(r.detail ?? {}).length ? JSON.stringify(r.detail) : ''}</td>
                <td className="small">{r.ip ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
