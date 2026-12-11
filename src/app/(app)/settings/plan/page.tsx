import { ActionForm } from '@/components/ActionForm';
import { requireClinicUser, tenantDb } from '@/lib/auth/session';
import { ANNUAL_MONTHS_CHARGED, daysLeft, dollars, PLANS, planName, STATUS_LABELS, type SubStatus } from '@/lib/billing/plans';
import { dateOnly } from '@/lib/format';
import { BOOKING_SYSTEMS, CLINIC_TYPES, SPACE_WORDS } from '@/lib/terms';
import { choosePlanAction, saveClinicProfileAction } from './actions';

export const dynamic = 'force-dynamic';

export default async function PlanPage() {
  const s = await requireClinicUser('settings.manage');
  const isOwner = s.permissions.has('staff.manage');
  const { sub, clinic } = await tenantDb(s, async (db) => ({
    sub: await db.one<{ tier: string; billing_cycle: string; price_cents: number; status: SubStatus; trial_ends_at: Date | null; card_on_file: boolean }>(
      'SELECT tier, billing_cycle, price_cents, status, trial_ends_at, card_on_file FROM subscriptions',
    ),
    clinic: await db.one<{ clinic_type: string; space_word: string; booking_system: string | null }>(
      'SELECT clinic_type, space_word, booking_system FROM clinics WHERE id = $1', [s.clinic.id],
    ),
  }));
  const left = daysLeft(sub?.trial_ends_at ?? null);
  const canChange = !!sub && ['trialing', 'active', 'past_due'].includes(sub.status);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Plan and clinic details</h1>
          <p className="muted small"><a href="/settings">← Settings</a></p>
        </div>
      </div>
      <div className="grid grid-2" style={{ alignItems: 'start' }}>
        <div className="card">
          <h3>Your plan</h3>
          {!sub ? <p className="muted">No plan on file. Email hello@tendwise.com.au and we’ll sort it out.</p> : (
            <>
              <p>
                <span className="badge">{STATUS_LABELS[sub.status]}</span> <strong>{planName(sub.tier)}</strong>
                {sub.status !== 'comped' && <>, {sub.billing_cycle === 'annual' ? `${dollars(sub.price_cents)} a year` : `${dollars(sub.price_cents)} a month`} (ex GST)</>}
              </p>
              {sub.status === 'trialing' && sub.trial_ends_at && (
                <div className="trial-bar"><span>Your free month ends <strong>{dateOnly(sub.trial_ends_at, s.clinic.timezone)}</strong>{left !== null && left >= 0 ? ` (${left} day${left === 1 ? '' : 's'} left)` : ''}. Nothing is charged before then.</span></div>
              )}
              <p className="small muted">
                Card payments are being set up. {sub.card_on_file ? 'Your card is on file.' : 'We’ll contact you to add a card before your free month ends; you won’t be charged without agreeing first.'}
              </p>
              {isOwner && canChange && (
                <ActionForm action={choosePlanAction} submitLabel="Save plan" pendingLabel="Saving…">
                  <div className="plan-pick">
                    {PLANS.map((p) => (
                      <label key={p.key} className="plan-option">
                        <input type="radio" name="plan" value={p.key} defaultChecked={p.key === sub.tier} />
                        <span><strong>{p.name}</strong> <span className="plan-price">{dollars(p.monthlyCents)}/mo</span><span className="small muted">{p.blurb}</span></span>
                      </label>
                    ))}
                  </div>
                  <div className="seg-radio">
                    <label><input type="radio" name="cycle" value="monthly" defaultChecked={sub.billing_cycle !== 'annual'} /> Pay monthly</label>
                    <label><input type="radio" name="cycle" value="annual" defaultChecked={sub.billing_cycle === 'annual'} /> Pay yearly: {ANNUAL_MONTHS_CHARGED} months’ price for 12</label>
                  </div>
                </ActionForm>
              )}
              {!isOwner && <p className="small muted">Only the clinic owner can change the plan.</p>}
            </>
          )}
        </div>

        <div className="card">
          <h3>Your clinic</h3>
          <ActionForm action={saveClinicProfileAction} submitLabel="Save" pendingLabel="Saving…">
            <div className="field">
              <label htmlFor="clinic_type">Kind of clinic</label>
              <select id="clinic_type" name="clinic_type" defaultValue={clinic?.clinic_type ?? 'other'}>
                {CLINIC_TYPES.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="space_word">Clients book into</label>
              <select id="space_word" name="space_word" defaultValue={clinic?.space_word ?? 'room'}>
                {Object.entries(SPACE_WORDS).map(([k, w]) => <option key={k} value={k}>{w.label}</option>)}
              </select>
              <span className="small muted">Used on the calendar, free slots and Book screens.</span>
            </div>
            <div className="field">
              <label htmlFor="booking_system">Booking system</label>
              <select id="booking_system" name="booking_system" defaultValue={clinic?.booking_system ?? 'other'}>
                {BOOKING_SYSTEMS.map((b) => <option key={b.key} value={b.key}>{b.label}</option>)}
              </select>
            </div>
          </ActionForm>
        </div>
      </div>
    </>
  );
}
