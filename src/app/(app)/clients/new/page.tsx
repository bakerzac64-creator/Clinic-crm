import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { createClientAction } from '../actions';

export default async function NewClientPage() {
  const s = await requireClinicUser('clients.write');
  const partners = await tenantDb(s, (db) => db.query<{ id: string; name: string }>('SELECT id, name FROM referral_partners ORDER BY name'));
  return (
    <>
      <div className="page-head"><h1>Add client</h1></div>
      <div className="card" style={{ maxWidth: 640 }}>
        <ActionForm action={createClientAction} submitLabel="Save client" pendingLabel="Saving…">
          <div className="grid grid-2" style={{ gap: 12, gridTemplateColumns: '1fr 1fr' }}>
            <div className="field"><label>First name</label><input name="first_name" required /></div>
            <div className="field"><label>Last name</label><input name="last_name" /></div>
            <div className="field"><label>Mobile</label><input name="phone" type="tel" placeholder="04xx xxx xxx" /></div>
            <div className="field"><label>Email</label><input name="email" type="email" /></div>
            <div className="field">
              <label>Source</label>
              <select name="source" defaultValue="Phone enquiry">
                {['Phone enquiry', 'Walk-in', 'Website', 'Google', 'Instagram', 'Facebook', 'Referral partner', 'Word of mouth', 'Other'].map((o) => <option key={o}>{o}</option>)}
              </select>
            </div>
            <div className="field">
              <label>Referral partner</label>
              <select name="referral_partner_id" defaultValue="">
                <option value="">None</option>
                {partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
          </div>
          <div className="field">
            <label>Notes (non-clinical only)</label>
            <textarea name="notes" placeholder="e.g. prefers early mornings, found us through the swim club" />
          </div>
          <div className="field small"><label><input type="checkbox" name="confirm_notes" /> Save anyway if the notes are flagged (they’re not clinical)</label></div>
          <div className="field small">
            <label><input type="checkbox" name="add_lead" defaultChecked /> Add to the lead pipeline as a new enquiry</label>
            <label><input type="checkbox" name="consent_sms" /> Client agreed to marketing SMS (offers, news)</label>
            <label><input type="checkbox" name="consent_email" /> Client agreed to marketing email</label>
          </div>
        </ActionForm>
      </div>
    </>
  );
}
