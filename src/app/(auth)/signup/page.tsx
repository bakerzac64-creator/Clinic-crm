import { redirect } from 'next/navigation';
import { ActionForm } from '@/components/ActionForm';
import { getSession } from '@/lib/auth/session';
import { ANNUAL_MONTHS_CHARGED, DEFAULT_PLAN, dollars, PLANS } from '@/lib/billing/plans';
import { MIN_PASSWORD } from '@/lib/invites';
import { AU_TIMEZONES, BOOKING_SYSTEMS, CLINIC_TYPES, SIGNUP_SOURCES, SPACE_WORDS } from '@/lib/terms';
import { TURNSTILE_SCRIPT, turnstileSiteKey } from '@/lib/turnstile';
import { signupAction } from './actions';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Start your free month · Tendwise' };

/**
 * Public signup. Linked from tendwise.com.au and Instagram as
 * /signup?src=website|instagram|... and optionally &plan=starter|growth|pro.
 */
export default async function SignupPage({ searchParams }: { searchParams: Promise<{ src?: string; plan?: string; cycle?: string }> }) {
  const sp = await searchParams;
  const s = await getSession();
  if (s && (!s.user.mfa_enabled || s.mfaPassed) && s.clinic) redirect('/');
  const siteKey = turnstileSiteKey();
  const src = SIGNUP_SOURCES.some((x) => x.key === sp.src) ? sp.src! : '';
  const plan = PLANS.some((p) => p.key === sp.plan) ? sp.plan! : DEFAULT_PLAN;
  const cycle = sp.cycle === 'annual' ? 'annual' : 'monthly';

  return (
    <div className="auth signup">
      <div className="card">
        <h1>Start your free month</h1>
        <p className="muted">
          Tendwise is the CRM for wellness and allied-health clinics: physio, chiro, osteo, massage, aesthetics, recovery, Pilates and more.
          Your first month is free, then your plan starts. No card needed today.
        </p>
        <ActionForm action={signupAction} submitLabel="Create my clinic" pendingLabel="Setting up your clinic…">
          {/* Honeypot: hidden from people, bots fill it. */}
          <div aria-hidden="true" style={{ position: 'absolute', left: '-10000px', width: 1, height: 1, overflow: 'hidden' }}>
            <label htmlFor="website">Leave this empty</label>
            <input id="website" name="website" tabIndex={-1} autoComplete="off" />
          </div>

          <h3 className="signup-step">1. You</h3>
          <div className="grid signup-two">
            <div className="field">
              <label htmlFor="owner_name">Your name</label>
              <input id="owner_name" name="owner_name" autoComplete="name" required autoFocus />
            </div>
            <div className="field">
              <label htmlFor="phone">Mobile</label>
              <input id="phone" name="phone" type="tel" autoComplete="tel" required placeholder="04xx xxx xxx" />
            </div>
          </div>
          <div className="field">
            <label htmlFor="email">Email (this is your login)</label>
            <input id="email" name="email" type="email" autoComplete="username" required />
          </div>
          <div className="grid signup-two">
            <div className="field">
              <label htmlFor="password">Password</label>
              <input id="password" name="password" type="password" autoComplete="new-password" minLength={MIN_PASSWORD} required />
            </div>
            <div className="field">
              <label htmlFor="confirm">Password again</label>
              <input id="confirm" name="confirm" type="password" autoComplete="new-password" minLength={MIN_PASSWORD} required />
            </div>
          </div>
          <p className="small muted" style={{ marginTop: -4 }}>At least {MIN_PASSWORD} characters. You’ll also set up an authenticator app, because clinic owners can see client details.</p>

          <h3 className="signup-step">2. Your clinic</h3>
          <div className="field">
            <label htmlFor="clinic_name">Clinic name</label>
            <input id="clinic_name" name="clinic_name" autoComplete="organization" required />
          </div>
          <div className="field">
            <label htmlFor="clinic_type">What kind of clinic?</label>
            <select id="clinic_type" name="clinic_type" required defaultValue="">
              <option value="" disabled>Choose one</option>
              {CLINIC_TYPES.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
            </select>
            <span className="small muted">Not for GP or medical-doctor practices.</span>
          </div>
          <div className="grid signup-two">
            <div className="field">
              <label htmlFor="space_word">Clients book into</label>
              <select id="space_word" name="space_word" defaultValue="">
                <option value="">Pick for me</option>
                {Object.entries(SPACE_WORDS).map(([k, w]) => <option key={k} value={k}>{w.label}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="timezone">State</label>
              <select id="timezone" name="timezone" defaultValue="Australia/Brisbane">
                {AU_TIMEZONES.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
              </select>
            </div>
          </div>
          <div className="field">
            <label htmlFor="booking_system">Booking system you use now</label>
            <select id="booking_system" name="booking_system" required defaultValue="">
              <option value="" disabled>Choose one</option>
              {BOOKING_SYSTEMS.map((b) => <option key={b.key} value={b.key}>{b.label}</option>)}
            </select>
            <span className="small muted">Keep using it. Tendwise works alongside it.</span>
          </div>

          <h3 className="signup-step">3. Your plan after the free month</h3>
          <div className="plan-pick">
            {PLANS.map((p) => (
              <label key={p.key} className="plan-option">
                <input type="radio" name="plan" value={p.key} defaultChecked={p.key === plan} />
                <span>
                  <strong>{p.name}</strong> <span className="plan-price">{dollars(p.monthlyCents)}/mo</span>
                  <span className="small muted">{p.blurb}</span>
                </span>
              </label>
            ))}
          </div>
          <div className="seg-radio">
            <label><input type="radio" name="cycle" value="monthly" defaultChecked={cycle === 'monthly'} /> Pay monthly</label>
            <label><input type="radio" name="cycle" value="annual" defaultChecked={cycle === 'annual'} /> Pay yearly: 12 months for the price of {ANNUAL_MONTHS_CHARGED}</label>
          </div>
          <p className="small muted">Prices in AUD. You can change plan or cancel any time during the free month.</p>

          {src ? <input type="hidden" name="source" value={src} /> : (
            <div className="field">
              <label htmlFor="source">How did you hear about Tendwise? (optional)</label>
              <select id="source" name="source" defaultValue="">
                <option value="">Prefer not to say</option>
                {SIGNUP_SOURCES.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
              </select>
            </div>
          )}

          <label className="row small" style={{ alignItems: 'flex-start', gap: 8, margin: '6px 0 12px' }}>
            <input type="checkbox" name="agree" required style={{ width: 'auto', marginTop: 3 }} />
            <span>I agree to the <a href="https://tendwise.com.au/terms.html" target="_blank" rel="noreferrer">terms</a> and <a href="https://tendwise.com.au/privacy.html" target="_blank" rel="noreferrer">privacy policy</a>, and I’m allowed to sign this clinic up.</span>
          </label>
          {siteKey && (
            <>
              <script src={TURNSTILE_SCRIPT} async defer />
              <div className="cf-turnstile" data-sitekey={siteKey} data-size="flexible" style={{ marginBottom: 12 }} />
            </>
          )}
        </ActionForm>
        <p className="small muted" style={{ marginTop: 14 }}>Already on Tendwise? <a href="/login">Sign in</a></p>
      </div>
    </div>
  );
}
