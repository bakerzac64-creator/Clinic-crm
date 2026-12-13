import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser } from '@/lib/auth/session';
import { CLOSED_CLINIC_RETENTION_DAYS, EXPORT_KINDS } from '@/lib/privacy';
import { closeClinicAction } from './actions';

export const dynamic = 'force-dynamic';

export default async function DataPage() {
  const s = await requireClinicUser('export.all');
  const isOwner = s.role === 'owner' && !s.support;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Your data</h1>
          <p className="muted small">Everything in {s.clinic.name}’s CRM belongs to you. Download it any time, as spreadsheets (CSV).</p>
        </div>
      </div>

      <div className="card">
        <h3>Download</h3>
        <ul className="stack" style={{ gap: 6, paddingLeft: 18 }}>
          {EXPORT_KINDS.map((k) => (
            <li key={k.kind}><a href={`/settings/data/export/${k.kind}`}>{k.label}</a></li>
          ))}
        </ul>
        <p className="small muted">Each download is recorded in the audit log.</p>
      </div>

      <div className="card">
        <h3>Deleting one client</h3>
        <p className="small">
          If someone asks you to remove their details, open their client page and use “Delete this client” at the bottom.
        </p>
      </div>

      {isOwner && (
        <details className="card">
          <summary><strong>Close your Tendwise account</strong></summary>
          <p className="small">
            Download anything you want to keep first. Closing signs everyone out straight away and stops all texts and
            emails. Your data is kept for {CLOSED_CLINIC_RETENTION_DAYS} days in case you change your mind (contact us to
            reopen), then permanently deleted.
          </p>
          <ActionForm action={closeClinicAction} submitLabel="Close the account" pendingLabel="Closing…">
            <label>Why are you leaving? (optional)<textarea name="reason" maxLength={500} rows={2} /></label>
            <label>Type <strong>{s.clinic.name}</strong> to confirm<input name="confirm_name" autoComplete="off" required /></label>
          </ActionForm>
        </details>
      )}
    </>
  );
}
