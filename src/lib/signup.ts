/**
 * Self-serve signup: a clinic owner finds Tendwise (website, Instagram...),
 * creates their login and clinic, and starts the founding-offer trial
 * (first month free). Tendwise's founder is emailed straight away so they
 * can reach out.
 *
 * validateSignup is pure (tested). createClinic does the database part in
 * one transaction: the clinic + trial come from signup_create_clinic() (the
 * app role can't insert clinics itself), the rest is written as crm_app
 * under the new clinic's row-level security.
 */
import type { Db } from './db';
import { audit } from './audit';
import { DEFAULT_PLAN, isCycle, isPlanKey, type BillingCycle, type PlanKey } from './billing/plans';
import { MIN_PASSWORD } from './invites';
import { RECIPES } from './messaging/recipes';
import {
  BOOKING_SYSTEMS, CLINIC_TYPES, isClinicType, isKnownTimezone, isSpaceWord, SIGNUP_SOURCES,
  type ClinicType, type SpaceWord,
} from './terms';
import { isPlainAddress } from './email/mime';

export interface SignupInput {
  ownerName: string;
  email: string;
  password: string;
  clinicName: string;
  clinicType: ClinicType;
  spaceWord: SpaceWord;
  bookingSystem: string;
  timezone: string;
  phone: string;
  plan: PlanKey;
  cycle: BillingCycle;
  source: string;
}

export type SignupCheck = { ok: true; input: SignupInput } | { ok: false; error: string };

/** Words that say this is a GP / medical-doctor practice, which Tendwise doesn't serve. */
const MEDICAL = /\b(gp|general practi(ce|tioner)s?|medical (centre|center|clinic|practice)|family (doctor|practice)|doctors?'? surgery)\b/i;

export const looksLikeGpPractice = (name: string) => MEDICAL.test(name);

/** Accepts "0412 345 678", "+61 412 345 678", "(07) 5555 1234". */
export const plausiblePhone = (p: string) => {
  const digits = p.replace(/[^\d]/g, '');
  return /^[\d\s()+-]{8,20}$/.test(p.trim()) && digits.length >= 8 && digits.length <= 15;
};

export function validateSignup(form: Record<string, string>): SignupCheck {
  const v = (k: string) => (form[k] ?? '').trim();
  const ownerName = v('owner_name');
  const email = v('email').toLowerCase();
  const password = form.password ?? '';
  const clinicName = v('clinic_name').replace(/\s+/g, ' ');
  const clinicType = v('clinic_type');
  const spaceWord = v('space_word') || CLINIC_TYPES.find((t) => t.key === clinicType)?.space || 'room';
  const bookingSystem = v('booking_system');
  const timezone = v('timezone') || 'Australia/Brisbane';
  const phone = v('phone');
  const plan = v('plan') || DEFAULT_PLAN;
  const cycle = v('cycle') || 'monthly';
  const src = v('source').toLowerCase();
  const source = SIGNUP_SOURCES.some((s) => s.key === src) ? src : src ? 'other' : 'website';

  if (!ownerName || ownerName.length > 80) return { ok: false, error: 'Enter your name.' };
  if (!isPlainAddress(email) || email.length > 200) return { ok: false, error: 'Enter a valid email address.' };
  if (password.length < MIN_PASSWORD) return { ok: false, error: `Use at least ${MIN_PASSWORD} characters for your password.` };
  if (password !== (form.confirm ?? '')) return { ok: false, error: 'The two passwords don’t match.' };
  if (clinicName.length < 2 || clinicName.length > 120) return { ok: false, error: 'Enter your clinic’s name.' };
  if (!isClinicType(clinicType)) return { ok: false, error: 'Choose what kind of clinic you run.' };
  if (looksLikeGpPractice(clinicName)) {
    return { ok: false, error: 'Tendwise is built for wellness and allied-health clinics, not GP or medical practices. If that’s a mistake, email hello@tendwise.com.au and we’ll set you up.' };
  }
  if (!isSpaceWord(spaceWord)) return { ok: false, error: 'Choose what your clients book into.' };
  if (!BOOKING_SYSTEMS.some((b) => b.key === bookingSystem)) return { ok: false, error: 'Tell us which booking system you use now.' };
  if (!isKnownTimezone(timezone)) return { ok: false, error: 'Choose your state.' };
  if (!plausiblePhone(phone)) return { ok: false, error: 'Enter a phone number we can reach you on.' };
  if (!isPlanKey(plan) || !isCycle(cycle)) return { ok: false, error: 'Choose a plan.' };
  if (form.agree !== 'on') return { ok: false, error: 'Please accept the terms and privacy policy.' };

  return {
    ok: true,
    input: { ownerName, email, password, clinicName, clinicType, spaceWord, bookingSystem, timezone, phone, plan, cycle, source },
  };
}

/** Mon–Fri 9–5, Sat 9–12 until the clinic sets its own hours. */
export const DEFAULT_OPEN_HOURS = {
  mon: [['09:00', '17:00']], tue: [['09:00', '17:00']], wed: [['09:00', '17:00']],
  thu: [['09:00', '17:00']], fri: [['09:00', '17:00']], sat: [['09:00', '12:00']],
};

export const DEFAULT_STAGES: [string, boolean, boolean][] = [
  ['New enquiry', false, false], ['Contacted', false, false], ['Booked first visit', false, false],
  ['Attended', false, false], ['Became a regular', true, false], ['Lost', false, true],
];

/**
 * Creates the clinic, trial, owner login, first location, pipeline and
 * automations (approval mode). Returns null when the email already has a login.
 * Runs inside one withTenant transaction (clinic context empty at the start).
 */
export async function createClinic(
  db: Db, input: SignupInput, passwordHash: string, ip: string | null,
): Promise<{ clinicId: string; userId: string } | null> {
  const exists = await db.one('SELECT 1 FROM users WHERE lower(email) = lower($1)', [input.email]);
  if (exists) return null;

  const c = await db.one<{ id: string }>(
    'SELECT signup_create_clinic($1, $2, $3, $4, $5, $6, $7, $8, $9) AS id',
    [input.clinicName, input.timezone, input.clinicType, input.spaceWord, input.bookingSystem, input.source, input.phone, input.plan, input.cycle],
  );
  const clinicId = c!.id;
  const u = await db.one<{ id: string }>(
    // Not confirmed yet: the owner clicks the link in the welcome email first.
    'INSERT INTO users (email, name, password_hash, email_verified_at) VALUES ($1, $2, $3, NULL) RETURNING id',
    [input.email, input.ownerName, passwordHash],
  );
  const userId = u!.id;
  await db.query("SELECT set_config('app.clinic_id', $1, true), set_config('app.user_id', $2, true)", [clinicId, userId]);

  await db.query(`INSERT INTO memberships (clinic_id, user_id, role) VALUES ($1, $2, 'owner')`, [clinicId, userId]);
  await db.query(`INSERT INTO locations (clinic_id, name, open_hours) VALUES ($1, 'Main clinic', $2)`, [clinicId, DEFAULT_OPEN_HOURS]);
  for (const [i, [name, won, lost]] of DEFAULT_STAGES.entries()) {
    await db.query(
      `INSERT INTO pipeline_stages (clinic_id, name, position, is_won, is_lost) VALUES ($1, $2, $3, $4, $5)`,
      [clinicId, name, i, won, lost],
    );
  }
  // Booking systems already send confirmations/reminders; don't double up until the clinic decides.
  const hasBookingSystem = input.bookingSystem !== 'none';
  for (const r of RECIPES) {
    await db.query(
      `INSERT INTO automations (clinic_id, recipe_key, enabled, approval_mode) VALUES ($1, $2, $3, true)`,
      [clinicId, r.key, !(hasBookingSystem && r.freshaSendsThis)],
    );
  }
  if (input.bookingSystem === 'fresha') {
    await db.query(`INSERT INTO integrations (clinic_id, type, status) VALUES ($1, 'fresha', 'not_connected')`, [clinicId]);
  }
  await audit(db, {
    clinicId, userId, action: 'clinic.signed_up', entity: 'clinic', entityId: clinicId, ip,
    detail: { plan: input.plan, cycle: input.cycle, type: input.clinicType, source: input.source },
  });
  return { clinicId, userId };
}

/** The founder's heads-up email. Owner contact details only; there are no clients yet. */
export function founderSignupEmail(a: {
  input: SignupInput; clinicId: string; trialEnds: Date; baseUrl: string;
  typeLabel: string; bookingLabel: string; sourceLabel: string; planLabel: string;
}): { subject: string; body: string } {
  const i = a.input;
  const ends = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', day: 'numeric', month: 'short', year: 'numeric' }).format(a.trialEnds);
  return {
    subject: `New Tendwise signup: ${i.clinicName}`,
    body: [
      `${i.clinicName} just signed up for Tendwise.`,
      [
        `Owner: ${i.ownerName}`,
        `Phone: ${i.phone}`,
        `Email: ${i.email}`,
        `Clinic type: ${a.typeLabel}`,
        `Booking system: ${a.bookingLabel}`,
        `Plan: ${a.planLabel}, ${i.cycle === 'annual' ? 'annual (2 months free)' : 'monthly'}`,
        `Free month ends: ${ends}`,
        `Found us via: ${a.sourceLabel}`,
      ].join('\n'),
      `Open them in the founder console: ${a.baseUrl}/admin/clinics/${a.clinicId}`,
      'A quick call in the first day or two is the best way to get them set up and paying.',
    ].join('\n\n'),
  };
}

export function welcomeEmail(a: { input: SignupInput; trialEnds: Date; baseUrl: string; confirmUrl?: string | null }): { subject: string; body: string } {
  const first = a.input.ownerName.split(/\s+/)[0];
  const ends = new Intl.DateTimeFormat('en-AU', { timeZone: a.input.timezone, day: 'numeric', month: 'long' }).format(a.trialEnds);
  return {
    subject: `Welcome to Tendwise, ${first}`,
    body: [
      `Hi ${first},`,
      `${a.input.clinicName} is set up on Tendwise and your free month runs until ${ends}. Nothing is charged before then, and we’ll check in before it ends.`,
      a.confirmUrl ? `First, confirm this is your email address (the link works for 3 days):\n${a.confirmUrl}` : '',
      `Sign in any time: ${a.baseUrl}/login`,
      'Your dashboard has a short getting-started list (connect your booking system, invite your team, add the website form). We’ll also give you a call in the next day or two to help you set up.',
      'Any questions, just reply to this email.',
      'Zac\nTendwise',
    ].filter(Boolean).join('\n\n'),
  };
}

export { BOOKING_SYSTEMS, CLINIC_TYPES };
