/**
 * Demo data. Fake people only (names are invented, emails use example.com,
 * mobiles use ACMA's reserved-for-fiction 0491 570 xxx range or are blank).
 *
 * Tenant 1 is shaped like the pilot clinic (made-up people and figures): a
 * small hyperbaric clinic with 2 chambers and one practitioner, about 40
 * visits a week, roughly 70% returning clients and 30% new, occupancy near
 * 25%, 30 min $55 / 50 min $105 sessions and two packs.
 * Tenant 2 is a small second clinic, there to prove tenant isolation.
 *
 * Run as the owner role (DATABASE_ADMIN_URL). Every row is written with
 * app.clinic_id set, the same way the app writes them.
 */
import pg from 'pg';
import { hashPassword } from '../src/lib/crypto';
import { normalizeAuPhone } from '../src/lib/phone';
import { zonedTimeToUtc, utcToZonedParts } from '../src/lib/fresha/parse-utils';
import { computeLifecycle } from '../src/lib/lifecycle';
import { runAutomations } from '../src/lib/messaging/engine';
import { RECIPES } from '../src/lib/messaging/recipes';
import { addReview, saveExcerpt, saveFeedback, setPublished } from '../src/lib/reviews/store';
import type { Db } from '../src/lib/db';
import { loadEnv } from './env';

loadEnv();
const DEMO_PASSWORD = 'demo-pass-2026';

const client = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_URL });
await client.connect();
const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as T[];
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await q<T>(sql, params))[0];
const asClinic = (id: string) => q("SELECT set_config('app.clinic_id', $1, false)", [id]);

// Deterministic randomness so every reset looks the same.
let seed = 20261129;
const rand = () => {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
const chance = (p: number) => rand() < p;
const weighted = <T>(pairs: [T, number][]) => {
  const total = pairs.reduce((a, [, w]) => a + w, 0);
  let r = rand() * total;
  for (const [v, w] of pairs) if ((r -= w) <= 0) return v;
  return pairs[pairs.length - 1][0];
};

const FIRST = ['Olivia', 'Liam', 'Charlotte', 'Noah', 'Amelia', 'Jack', 'Isla', 'Oliver', 'Mia', 'William', 'Ava', 'Henry', 'Grace', 'Leo',
  'Chloe', 'Thomas', 'Sophie', 'Lucas', 'Ruby', 'James', 'Ella', 'Harrison', 'Zara', 'Mason', 'Ivy', 'Hudson', 'Matilda', 'Archie', 'Evie',
  'Cooper', 'Harper', 'Riley', 'Willow', 'Lachlan', 'Sienna', 'Hamish', 'Maya', 'Angus', 'Frankie', 'Kai', 'Priya', 'Arjun', 'Mei', 'Tane',
  'Aroha', 'Nikos', 'Elena', 'Tariq', 'Leila', 'Duc', 'Linh', 'Sione', 'Grant', 'Deb', 'Craig', 'Michelle', 'Wayne', 'Kerry', 'Bruce', 'Leanne'];
const LAST = ['Whitfield', 'Marlow', 'Ashby', 'Thornton', 'Kendrick', 'Pembury', 'Calloway', 'Brennan', 'Okafor', 'Delacroix', 'Varga',
  'Halloran', 'Strickland', 'Moffat', 'Quill', 'Ravensworth', 'Tolliver', 'Underwood', 'Vance', 'Wexley', 'Yardley', 'Abernathy', 'Bellamy',
  'Corrigan', 'Dunmore', 'Ellery', 'Fairweather', 'Garroway', 'Hastings', 'Ingram', 'Jessop', 'Kilbride', 'Lockhart', 'Merriweather',
  'Northcott', 'Ormsby', 'Penhallow', 'Rutherford', 'Selwyn', 'Treloar', 'Nguyen-Hale', 'Papadakis', 'Ramaswamy', 'Te Rangi', 'Fonoti'];
// ACMA reserves 0491 570 xxx-style numbers for use in fiction; they are never allocated.
const FICTION_MOBILES = ['0491 570 006', '0491 570 156', '0491 570 157', '0491 570 158', '0491 570 159', '0491 570 110', '0491 570 313',
  '0491 570 737', '0491 571 266', '0491 571 491', '0491 571 804', '0491 572 549', '0491 572 665', '0491 572 983', '0491 573 770',
  '0491 573 087', '0491 574 118', '0491 574 632', '0491 575 254', '0491 575 789', '0491 576 398', '0491 576 801', '0491 577 426',
  '0491 577 644', '0491 578 957', '0491 578 148', '0491 578 888', '0491 579 212', '0491 579 760', '0491 579 455'];

const DAY = 86_400_000;
const now = new Date();

async function makeUser(email: string, name: string, platformAdmin = false) {
  return (await one<{ id: string }>(
    `INSERT INTO users (email, name, password_hash, is_platform_admin) VALUES ($1, $2, $3, $4) RETURNING id`,
    [email, name, await hashPassword(DEMO_PASSWORD), platformAdmin],
  )).id;
}

/** Local wall-clock date `daysFromToday` days from today in tz, at h:m. */
function localAt(tz: string, daysFromToday: number, h: number, m: number) {
  const p = utcToZonedParts(now, tz);
  const d = new Date(Date.UTC(p.y, p.m - 1, p.d + daysFromToday));
  return zonedTimeToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), h, m, tz);
}
function localDow(tz: string, daysFromToday: number) {
  const p = utcToZonedParts(now, tz);
  return new Date(Date.UTC(p.y, p.m - 1, p.d + daysFromToday)).getUTCDay();
}

const usedNames = new Set<string>();
function fakePerson(i: number) {
  let first: string, last: string;
  do { first = pick(FIRST); last = pick(LAST); } while (usedNames.has(first + last));
  usedNames.add(first + last);
  const email = chance(0.85) ? `${first}.${last}`.toLowerCase().replace(/[^a-z.]/g, '') + `${i}@example.com` : null;
  const phone = i < FICTION_MOBILES.length ? FICTION_MOBILES[i] : null;
  return { first, last, email, phone };
}

// ───────────────────────── Reset demo tenants ─────────────────────────
await q('BEGIN');
await q(`DELETE FROM clinics WHERE name LIKE '%(Demo)'`);
await q(`DELETE FROM users WHERE email LIKE '%.demo'`);

// ───────────────────────── Users ─────────────────────────
const adminId = await makeUser('admin@crm.demo', 'Platform Admin', true);
const hbotOwner = await makeUser('owner@hbot.demo', 'Demo Owner');
const marketer = await makeUser('marketing@hbot.demo', 'Demo Marketer');
const cryoOwner = await makeUser('owner@northside.demo', 'Northside Owner');

// ───────────────────────── Tenant 1: hyperbaric clinic ─────────────────────────
const TZ1 = 'Australia/Brisbane';
const hbot = (await one<{ id: string }>(
  `INSERT INTO clinics (name, timezone, plan, status, clinic_type, space_word, booking_system, signup_source, contact_phone, created_at)
   VALUES ('Hyperbaric O2 Health (Demo)', $1, 'pilot', 'active', 'recovery', 'chamber', 'fresha', 'referral', '0491 570 110', now() - interval '40 days') RETURNING id`,
  [TZ1],
)).id;
await asClinic(hbot);
await q(`INSERT INTO memberships (clinic_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'marketing')`, [hbot, hbotOwner, marketer]);
await q(`INSERT INTO clinic_profiles (clinic_id, tone_notes, services_summary) VALUES ($1, $2, $3)`, [
  hbot, 'Warm, plain and calm. First names. No medical claims.', 'Hyperbaric oxygen sessions in 2 private chambers, plus consults with our practitioner. 30 or 50 minute sessions, packs available.',
]);

const OPEN_HOURS = { mon: [['08:00', '18:00']], tue: [['08:00', '18:00']], wed: [['08:00', '18:00']], thu: [['08:00', '18:00']], fri: [['08:00', '18:00']], sat: [['08:00', '13:00']] };
const loc = (await one<{ id: string }>(
  `INSERT INTO locations (clinic_id, name, address, open_hours, parking, booking_app_url) VALUES ($1, 'Bowen Hills', 'Bowen Hills QLD 4006', $2, $3, 'https://partners.fresha.com/calendar') RETURNING id`,
  [hbot, OPEN_HOURS, 'Two free customer bays behind the building, entry from the side lane. Street parking nearby is 2-hour metered.'],
)).id;
const chambers: string[] = [];
for (const n of [1, 2]) {
  chambers.push((await one<{ id: string }>(
    `INSERT INTO resources (clinic_id, location_id, name, kind) VALUES ($1, $2, $3, 'chamber') RETURNING id`, [hbot, loc, `Chamber ${n}`],
  )).id);
}
// The practitioner is a bookable resource too, for consults (not counted in chamber occupancy).
const practitioner = (await one<{ id: string }>(
  `INSERT INTO resources (clinic_id, location_id, name, kind) VALUES ($1, $2, 'Matt', 'practitioner') RETURNING id`, [hbot, loc],
)).id;
const s30 = (await one<{ id: string }>(`INSERT INTO services (clinic_id, name, duration_min, price_cents) VALUES ($1, '30 min session', 30, 5500) RETURNING id`, [hbot])).id;
const s50 = (await one<{ id: string }>(`INSERT INTO services (clinic_id, name, duration_min, price_cents) VALUES ($1, '50 min session', 50, 10500) RETURNING id`, [hbot])).id;
const consult = (await one<{ id: string }>(`INSERT INTO services (clinic_id, name, duration_min, price_cents) VALUES ($1, 'Consult', 30, 8000) RETURNING id`, [hbot])).id;
// Expiry periods are placeholders until confirmed with the clinic.
const pack10 = (await one<{ id: string }>(
  `INSERT INTO pack_products (clinic_id, name, credits, price_cents, expiry_days, eligible_service_ids) VALUES ($1, '10-pack', 10, 80000, 365, $2) RETURNING id`,
  [hbot, [s30, s50]],
)).id;
const pack6 = (await one<{ id: string }>(
  `INSERT INTO pack_products (clinic_id, name, credits, price_cents, expiry_days, eligible_service_ids) VALUES ($1, 'Buy 5 get 6th free', 6, 52500, 180, $2) RETURNING id`,
  [hbot, [s30, s50]],
)).id;

const stageIds: Record<string, string> = {};
for (const [i, [name, won, lost]] of ([
  ['New enquiry', false, false], ['Contacted', false, false], ['Booked first session', false, false],
  ['Attended', false, false], ['Bought pack', true, false], ['Lost', false, true],
] as [string, boolean, boolean][]).entries()) {
  stageIds[name] = (await one<{ id: string }>(
    `INSERT INTO pipeline_stages (clinic_id, name, position, is_won, is_lost) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [hbot, name, i, won, lost],
  )).id;
}
const partners = [];
for (const [name, type] of [['Riverside Sports Physio (demo)', 'physio'], ['Valley Chiropractic (demo)', 'chiro'], ['Brisbane Masters Swim Club (demo)', 'club'], ['Inner North PT Studio (demo)', 'pt']]) {
  partners.push((await one<{ id: string }>(`INSERT INTO referral_partners (clinic_id, name, type) VALUES ($1, $2, $3) RETURNING id`, [hbot, name, type])).id);
}
await q(`INSERT INTO integrations (clinic_id, type, status) VALUES ($1, 'fresha', 'csv_and_email')`, [hbot]);

// Clients: join day spread over the past ~7 months, growing toward today; some churn.
// "How did you hear about us?" answers; "Phone enquiry" means staff didn't ask.
const SOURCES: [string, number][] = [['Google', 26], ['Friend or family', 24], ['Health practitioner', 14], ['Instagram or Facebook', 10],
  ['Walked or drove past', 6], ['Fresha', 4], ['Phone enquiry', 16]];
const REFERRED = 'Health practitioner';
interface SimClient { id: string; joinDay: number; churnDay: number; gapDays: number; books: boolean; source: string }
const sim: SimClient[] = [];
const CLIENTS = 135;
for (let i = 0; i < CLIENTS; i++) {
  const p = fakePerson(i);
  const joinDay = -Math.floor(Math.pow(rand(), 1.15) * 210) + 2; // a steady trickle, a bit more recently
  const source = weighted(SOURCES);
  const partner = source === REFERRED ? pick(partners) : null;
  const churnDay = chance(0.5) ? joinDay + 7 + Math.floor(rand() * 80) : 9999;
  const c = await one<{ id: string }>(
    `INSERT INTO clients (clinic_id, first_name, last_name, phone, phone_e164, email, source, referral_partner_id, tags, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [hbot, p.first, p.last, p.phone, normalizeAuPhone(p.phone), p.email, source, partner,
     chance(0.15) ? ['athlete'] : chance(0.1) ? ['early-mornings'] : [], new Date(now.getTime() + Math.min(0, joinDay) * DAY)],
  );
  // Visit rhythm: regulars every few days, occasional visitors every couple of weeks.
  const gapDays = weighted([[5, 10], [7, 25], [10, 25], [14, 25], [21, 15]] as [number, number][]);
  sim.push({ id: c.id, joinDay: Math.min(0, joinDay), churnDay, gapDays, books: chance(0.85), source });
  if (p.email && chance(0.55)) {
    await q(`INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at)
             VALUES ($1, $2, 'email', 'marketing', 'granted', 'Yes, send me offers and news by email. Unsubscribe any time.', 'form', $3)`,
      [hbot, c.id, new Date(now.getTime() + Math.min(0, joinDay) * DAY)]);
  }
  if (p.phone && chance(0.4)) {
    await q(`INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at)
             VALUES ($1, $2, 'sms', 'marketing', 'granted', 'Yes, text me offers. Reply STOP to opt out.', 'verbal', $3)`,
      [hbot, c.id, new Date(now.getTime() + Math.min(0, joinDay) * DAY)]);
  }
}

// Bookings: each client visits on their own rhythm, placed into a free chamber slot.
const END_DAY = 7;
const taken = new Set<string>(); // "day|hour|chamberIndex"
/** Chambers are 0 and 1; 2 is the practitioner (consults). */
function freeSlot(day: number, consult = false): { day: number; hour: number; chamber: number } | null {
  for (let d = day; d < day + 4 && d <= END_DAY; d++) {
    const dow = localDow(TZ1, d);
    const hours = dow === 0 ? [] : dow === 6 ? [8, 9, 10, 11, 12] : [8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
    const order = [...hours].sort(() => rand() - 0.5);
    for (const hour of order) {
      for (const ch of consult ? [2] : [0, 1].sort(() => rand() - 0.5)) {
        const k = `${d}|${hour}|${ch}`;
        if (!taken.has(k)) { taken.add(k); return { day: d, hour, chamber: ch }; }
      }
    }
  }
  return null;
}

let bookingCount = 0;
for (const c of sim) {
  if (!c.books) continue;
  let day = c.joinDay + Math.floor(rand() * 5);
  let completed = 0;
  let pack: { id: string; left: number } | null = null;
  let futureBooked = false;
  while (day <= END_DAY && day < c.churnDay && !futureBooked) {
    const isConsult = chance(0.12);
    const slot = freeSlot(day, isConsult);
    if (!slot) break;
    const startsAt = localAt(TZ1, slot.day, slot.hour, 0);
    const past = startsAt < now;
    futureBooked = !past;
    const svc = isConsult ? { id: consult, min: 30, price: 8000 } : chance(0.7) ? { id: s50, min: 50, price: 10500 } : { id: s30, min: 30, price: 5500 };
    const status = past ? weighted([['completed', 90], ['no_show', 4], ['cancelled', 6]] as [string, number][]) : 'booked';
    const usePack = !isConsult && pack !== null && pack.left > 0;
    await q(
      `INSERT INTO bookings (clinic_id, client_id, service_id, resource_id, starts_at, ends_at, status, price_cents, pack_purchase_id,
                             source_system, external_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'fresha', $10, $11)`,
      [hbot, c.id, svc.id, slot.chamber === 2 ? practitioner : chambers[slot.chamber], startsAt, new Date(startsAt.getTime() + svc.min * 60000), status,
       usePack ? null : svc.price, usePack ? pack!.id : null, `DEMO${100000 + bookingCount}`,
       new Date(Math.min(now.getTime(), startsAt.getTime() - (1 + Math.floor(rand() * 7)) * DAY))],
    );
    bookingCount++;
    if (status === 'completed') {
      completed++;
      if (usePack) {
        pack!.left--;
        await q(`UPDATE pack_purchases SET credits_used = credits_used + 1 WHERE id = $1`, [pack!.id]);
      }
      // After the first visit (or when a pack runs out) some clients buy a pack.
      if ((completed === 1 && chance(0.35)) || (pack && pack.left === 0 && chance(0.5))) {
        const tenPack = chance(0.6);
        const purchasedAt = new Date(startsAt.getTime() + 60 * 60000);
        const pp = await one<{ id: string }>(
          `INSERT INTO pack_purchases (clinic_id, client_id, pack_product_id, purchased_at, price_cents, credits_total, expires_at, source_system)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'fresha') RETURNING id`,
          [hbot, c.id, tenPack ? pack10 : pack6, purchasedAt, tenPack ? 80000 : 52500, tenPack ? 10 : 6,
           new Date(purchasedAt.getTime() + (tenPack ? 365 : 180) * DAY)],
        );
        pack = { id: pp.id, left: tenPack ? 10 : 6 };
      } else if (completed === 1 && chance(0.4)) {
        break; // one-off visitor
      }
    }
    // Pack holders come a bit more often.
    const gap = Math.max(2, Math.round((pack && pack.left > 0 ? c.gapDays * 0.75 : c.gapDays) * (0.7 + rand() * 0.6)));
    day = slot.day + gap;
  }
}

// A few packs sold long ago and close to expiry, so "expiring in 30 days" has something to show.
for (const c of sim.filter((x) => x.joinDay < -150).slice(0, 4)) {
  const purchasedAt = new Date(now.getTime() - (180 - 12 - Math.floor(rand() * 14)) * DAY);
  await q(`INSERT INTO pack_purchases (clinic_id, client_id, pack_product_id, purchased_at, price_cents, credits_total, credits_used, expires_at)
           VALUES ($1, $2, $3, $4, 52500, 6, $5, $6)`, [hbot, c.id, pack6, purchasedAt, 2 + Math.floor(rand() * 3), new Date(purchasedAt.getTime() + 180 * DAY)]);
}

// Leads: recent newcomers sit on the pipeline at the stage their bookings imply.
const recent = sim.filter((c) => c.joinDay >= -56);
for (const c of recent) {
  const stats = await one<{ completed: number; any: number }>(
    `SELECT count(*) FILTER (WHERE status = 'completed')::int AS completed, count(*) FILTER (WHERE status <> 'cancelled')::int AS any FROM bookings WHERE client_id = $1`, [c.id],
  );
  const hasPack = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM pack_purchases WHERE client_id = $1`, [c.id])).n > 0;
  let stage = hasPack ? 'Bought pack' : stats.completed > 0 ? 'Attended' : stats.any > 0 ? 'Booked first session' : chance(0.5) ? 'New enquiry' : 'Contacted';
  if (stage === 'Contacted' && chance(0.3)) stage = 'Lost';
  const created = new Date(now.getTime() + c.joinDay * DAY);
  await q(`INSERT INTO leads (clinic_id, client_id, pipeline_stage_id, source, owner_user_id, lost_reason, created_at, stage_changed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [hbot, c.id, stageIds[stage], c.source, hbotOwner, stage === 'Lost' ? pick(['Price', 'No reply', 'Chose another clinic']) : null,
     created, new Date(Math.min(now.getTime(), created.getTime() + (1 + rand() * 6) * DAY))]);
}
// Plus fresh enquiries from the last few days that haven't booked.
for (let i = 0; i < 6; i++) {
  const p = fakePerson(200 + i);
  const created = new Date(now.getTime() - rand() * 4 * DAY);
  const source = weighted(SOURCES);
  const c = await one<{ id: string }>(
    `INSERT INTO clients (clinic_id, first_name, last_name, email, source, referral_partner_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [hbot, p.first, p.last, p.email, source, source === REFERRED ? pick(partners) : null, created],
  );
  await q(`INSERT INTO leads (clinic_id, client_id, pipeline_stage_id, source, created_at, stage_changed_at) VALUES ($1, $2, $3, $4, $5, $5)`,
    [hbot, c.id, stageIds[i < 4 ? 'New enquiry' : 'Contacted'], source, created]);
}

// Call consent on some open leads (no rand() here, so the rest of the demo stays the same).
{
  const open = await q<{ client_id: string; created_at: Date }>(
    `SELECT l.client_id, l.created_at FROM leads l JOIN pipeline_stages ps ON ps.id = l.pipeline_stage_id JOIN clients c ON c.id = l.client_id
     WHERE l.clinic_id = $1 AND NOT ps.is_won AND NOT ps.is_lost AND c.phone_e164 IS NOT NULL ORDER BY l.created_at DESC`, [hbot],
  );
  const wording = 'I’m happy for Hyperbaric O2 Health (Demo) to call me about this enquiry. The call may be from an AI assistant, and I can ask for a person or say no to calls at any time.';
  for (const [i, l] of open.entries()) {
    if (i % 2 === 1) continue;
    await q(`INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at)
             VALUES ($1, $2, 'phone', 'enquiry_call', 'granted', $3, 'form', $4)`, [hbot, l.client_id, wording, l.created_at]);
    if (i === 4) {
      await q(`INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at, withdrawn_at)
               VALUES ($1, $2, 'phone', 'enquiry_call', 'withdrawn', 'Recorded by staff: asked not to be called', 'staff', $3, $3)`,
        [hbot, l.client_id, new Date(l.created_at.getTime() + DAY)]);
    }
  }
}

// Lifecycle from bookings (same rules the app uses).
const lc = await q<{ id: string; completed: number; upcoming: number; last_visit_at: Date | null }>(
  `SELECT c.id, count(b.*) FILTER (WHERE b.status = 'completed')::int AS completed,
          count(b.*) FILTER (WHERE b.status = 'booked' AND b.starts_at > now())::int AS upcoming,
          max(b.starts_at) FILTER (WHERE b.status = 'completed') AS last_visit_at
   FROM clients c LEFT JOIN bookings b ON b.client_id = c.id WHERE c.clinic_id = $1 GROUP BY c.id`, [hbot],
);
for (const r of lc) {
  await q(`UPDATE clients SET lifecycle_stage = $2, last_visit_at = $3 WHERE id = $1`,
    [r.id, computeLifecycle({ completed: r.completed, upcoming: r.upcoming, lastVisitAt: r.last_visit_at }), r.last_visit_at]);
}
await q(`INSERT INTO audit_log (clinic_id, actor_kind, action, detail) VALUES ($1, 'system', 'import.fresha_appointments', $2)`, [hbot, { note: 'Demo seed' }]);

// ───────────────────────── Tenant 2: isolation check ─────────────────────────
const TZ2 = 'Australia/Sydney';
const cryo = (await one<{ id: string }>(
  `INSERT INTO clinics (name, timezone, plan, status, clinic_type, space_word, booking_system, signup_source, contact_phone, created_at)
   VALUES ('Northside Cryo & Float (Demo)', $1, 'trial', 'trial', 'recovery', 'room', 'fresha', 'instagram', '0491 570 156', now() - interval '18 days') RETURNING id`, [TZ2],
)).id;
await asClinic(cryo);
await q(`INSERT INTO memberships (clinic_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'marketing')`, [cryo, cryoOwner, marketer]);
const loc2 = (await one<{ id: string }>(`INSERT INTO locations (clinic_id, name, open_hours) VALUES ($1, 'Chatswood', $2) RETURNING id`,
  [cryo, { mon: [['07:00', '19:00']], tue: [['07:00', '19:00']], wed: [['07:00', '19:00']], thu: [['07:00', '19:00']], fri: [['07:00', '19:00']], sat: [['08:00', '14:00']], sun: [['08:00', '14:00']] }])).id;
const room = (await one<{ id: string }>(`INSERT INTO resources (clinic_id, location_id, name, kind) VALUES ($1, $2, 'Cryo room', 'room') RETURNING id`, [cryo, loc2])).id;
const float = (await one<{ id: string }>(`INSERT INTO services (clinic_id, name, duration_min, price_cents) VALUES ($1, 'Float 60', 60, 9000) RETURNING id`, [cryo])).id;
for (const [i, name] of ['New enquiry', 'Contacted', 'Booked', 'Visited', 'Member'].entries()) {
  await q(`INSERT INTO pipeline_stages (clinic_id, name, position, is_won) VALUES ($1, $2, $3, $4)`, [cryo, name, i, name === 'Member']);
}
for (let i = 0; i < 25; i++) {
  const p = fakePerson(300 + i);
  const c = await one<{ id: string }>(
    `INSERT INTO clients (clinic_id, first_name, last_name, email, source, created_at) VALUES ($1, $2, $3, $4, 'Google', $5) RETURNING id`,
    [cryo, p.first, p.last, p.email, new Date(now.getTime() - rand() * 60 * DAY)],
  );
  const day = -Math.floor(rand() * 30);
  const startsAt = localAt(TZ2, day, 9 + Math.floor(rand() * 8), 0);
  await q(`INSERT INTO bookings (clinic_id, client_id, service_id, resource_id, starts_at, ends_at, status, price_cents) VALUES ($1, $2, $3, $4, $5, $6, 'completed', 9000)`,
    [cryo, c.id, float, room, startsAt, new Date(startsAt.getTime() + 3600000)]);
  await q(`UPDATE clients SET lifecycle_stage = 'first_booking', last_visit_at = $2 WHERE id = $1`, [c.id, startsAt]);
}

// Automations: everything Fresha doesn't already send is on, in approval mode.
await asClinic(hbot);
await q(`UPDATE clinics SET brand = brand || '{"booking_url": "https://example.com/book/hyperbaric-demo"}' WHERE id = $1`, [hbot]);
for (const r of RECIPES) {
  await q(`INSERT INTO automations (clinic_id, recipe_key, enabled, approval_mode) VALUES ($1, $2, $3, true)`, [hbot, r.key, !r.freshaSendsThis]);
}

// Reviews: a few review pages already answered, and testimonials to check (all fake).
await q(`UPDATE clinics SET brand = brand || '{"google_review_url": "https://example.com/google-review/hyperbaric-demo"}' WHERE id = $1`, [hbot]);
{
  const sdb: Db = { query: (sql, p) => q(sql, p), one: async (sql, p) => (await q(sql, p))[0] ?? null } as Db;
  const past = await q<{ client_id: string }>(
    `SELECT client_id FROM bookings WHERE clinic_id = $1 AND status = 'completed' GROUP BY client_id ORDER BY min(starts_at) LIMIT 8`, [hbot],
  );
  const answers: ({ rating: number | null; text: string; consent: boolean } | 'google' | null)[] = [
    { rating: 5, text: 'Lovely staff and the rooms were spotless. Booking online was easy.', consent: true },
    { rating: 5, text: 'My knee pain is so much better after ten sessions. The team were so welcoming!', consent: true },
    { rating: 2, text: 'Had to wait 20 minutes past my booking time.', consent: false },
    { rating: 4, text: '', consent: false },
    'google', 'google', null, null,
  ];
  for (const [i, { client_id }] of past.entries()) {
    const when = new Date(now.getTime() - (40 - i * 4) * DAY);
    const a = answers[i];
    const [rr] = await q<{ id: string }>(
      `INSERT INTO review_requests (clinic_id, client_id, created_at, sent_at, opened_at, google_clicked_at)
       VALUES ($1, $2, $3, $3, $4, $5) RETURNING id`,
      [hbot, client_id, when, a ? new Date(when.getTime() + 3600e3) : null, a === 'google' ? new Date(when.getTime() + 3700e3) : null],
    );
    if (a && a !== 'google') {
      await saveFeedback(sdb, hbot, rr.id, a);
      const at = new Date(when.getTime() + 2 * 3600e3);
      await q(`UPDATE review_requests SET feedback_at = $2 WHERE id = $1`, [rr.id, at]);
      await q(`UPDATE reviews SET created_at = $2 WHERE review_request_id = $1`, [rr.id, at]);
      await q(`UPDATE tasks SET created_at = $2, due_at = $3 WHERE client_id = $1 AND title LIKE '%about their feedback%'`, [client_id, at, new Date(at.getTime() + DAY)]);
    }
  }
  const praised = await q<{ id: string }>(`SELECT id FROM reviews WHERE clinic_id = $1 AND ahpra_status = 'pass'`, [hbot]);
  for (const r of praised) await setPublished(sdb, r.id, hbotOwner, true);
  const g = await addReview(sdb, hbot, hbotOwner, {
    source: 'google', authorName: 'Jordan P.', rating: 5, consent: true,
    text: 'Friendly, professional and always on time. Easy to find too.',
  });
  await setPublished(sdb, g, hbotOwner, true);
  const flagged = await addReview(sdb, hbot, hbotOwner, {
    source: 'google', authorName: 'Riley M.', rating: 5, consent: true,
    text: 'Nothing else worked for my back until I came here. Best treatment in Brisbane. Easy booking and a warm welcome.',
  });
  await saveExcerpt(sdb, flagged, hbotOwner, 'Easy booking and a warm welcome.');
}

// Session page for the demo clinic: the default "what to expect" page for every service.
await q(`INSERT INTO session_pages (clinic_id, title, slug, content, published, is_default, compliance_status) VALUES ($1, $2, 'first-session', $3, true, true, 'pass')`, [hbot,
  'Your hyperbaric session', { text: `## Before you arrive
Please arrive 10 minutes early so we can get you settled in.
- Wear comfortable cotton clothing
- Leave jewellery, watches and phones in the locker
- Skip lotions, perfume and hair products on the day
- Bring a water bottle and something to read or listen to

## During your session
Your ears will feel the pressure change, a bit like taking off in a plane. We'll show you how to clear them, and you can ask us to pause at any time.

## After your session
Take it easy for the rest of the day and keep drinking water.

## Running late?
Give us a call and we'll do our best to fit you in.` }]);

// Fresha "Monthly summary" figures for the last two months (made up, shaped like a small clinic).
{
  const p = utcToZonedParts(now, TZ1);
  const monthKey = (back: number) => { const d = new Date(Date.UTC(p.y, p.m - 1 - back, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`; };
  for (const [back, m] of [
    [2, { sales: 1090500, appts: 165, avg: 9620, occ: 0.235, clients: 56, nw: 18, ret: 38, ch: { Offline: 830000, 'Book now link': 197000, Marketing: 41500, 'Fresha Marketplace': 22000 },
          chg: { sales: 0.021, appointments: 0.012, avgSale: 0.006, occupancy: 0.004, clients: 0.036 } }],
    [1, { sales: 1072000, appts: 160, avg: 9240, occ: 0.23, clients: 55, nw: 17, ret: 38, ch: { Offline: 812000, 'Book now link': 214000, Marketing: 26000, 'Fresha Marketplace': 20000 },
          chg: { sales: -0.017, appointments: -0.03, avgSale: -0.039, occupancy: -0.005, clients: -0.018 } }],
  ] as const) {
    await q(`INSERT INTO monthly_summaries (clinic_id, month, sales_cents, appointments, avg_sale_cents, occupancy, clients, new_clients, returning_clients,
                                            sales_by_channel, new_by_source, changes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [hbot, monthKey(back), m.sales, m.appts, m.avg, m.occ, m.clients, m.nw, m.ret, m.ch, { Offline: Math.round(m.nw * 0.7), 'Book now link': Math.round(m.nw * 0.25) }, m.chg]);
  }
}

// AI text-back: switched on in test mode (no SMS account, so nothing is ever sent), approved
// FAQ answers, and two sample conversations on recent enquiries.
{
  await q(`INSERT INTO textback_settings (clinic_id, enabled, sign_off, hours_text) VALUES ($1, true, $2, $3)`,
    [hbot, 'the team at Hyperbaric O2 Health (Demo)', 'Mon to Fri 8am to 6pm, Sat 8am to 1pm']);
  const faqs: [string, string, boolean][] = [
    ['How much is a session?', 'A 30 minute session is $55 and a 50 minute session is $105.', true],
    ['Do you have packs?', 'Yes: a 10-pack for $800 (valid 12 months), or buy 5 sessions and get the 6th free for $525 (valid 6 months).', true],
    ['How long does a first visit take?', 'Allow about an hour for your first visit: a short chat with Matt, then your session.', true],
    ['What should I wear or bring?', 'Comfortable cotton clothes, and leave jewellery and electronics at home or in our lockers. We have water and towels.', true],
    ['Where do I park?', 'Two free customer bays behind the building, entry from the side lane. Street parking nearby is 2-hour metered.', true],
    ['What are your opening hours?', 'Monday to Friday 8am to 6pm, Saturday 8am to 1pm.', true],
    ['What is your cancellation policy?', 'Please give us 24 hours notice to move or cancel a session.', true],
    ['Do you offer gift vouchers?', '[Your answer]', false],
  ];
  for (const [i, [question, answer, ok]] of faqs.entries()) {
    await q(`INSERT INTO faq_cards (clinic_id, question, answer, position, approved_at, approved_by) VALUES ($1, $2, $3, $4, $5, $6)`,
      [hbot, question, answer, i + 1, ok ? new Date(now.getTime() - 3 * DAY) : null, ok ? hbotOwner : null]);
  }
  const open = await q<{ client_id: string; lead_id: string; first_name: string; created_at: Date }>(
    `SELECT l.client_id, l.id AS lead_id, c.first_name, l.created_at FROM leads l JOIN pipeline_stages ps ON ps.id = l.pipeline_stage_id
     JOIN clients c ON c.id = l.client_id
     WHERE l.clinic_id = $1 AND NOT ps.is_won AND NOT ps.is_lost AND c.phone_e164 LIKE '+614%' ORDER BY l.created_at DESC LIMIT 2`, [hbot],
  );
  const smsWording = 'Text me a reply about this enquiry. Replies may come from Hyperbaric O2 Health (Demo)’s automated assistant, and I can reply STOP at any time.';
  const scripts: { status: 'ai' | 'handoff'; reason?: string; lines: [('in' | 'out'), string][] }[] = [
    { status: 'ai', lines: [
      ['out', 'Hi {name}, thanks for your enquiry. It’s the team at Hyperbaric O2 Health (Demo), via our automated assistant. Answering your question in a sec. Reply STOP to opt out.'],
      ['in', 'How much is a first session and is there parking?'],
      ['out', 'A 30 minute session is $55 and a 50 minute one is $105. There are two free customer bays behind the building, entry from the side lane. Book here: https://example.com/book/hyperbaric-demo'],
      ['in', 'Great thanks, will book for Saturday'],
      ['out', 'Lovely, see you Saturday! Allow about an hour for your first visit.'],
    ] },
    { status: 'handoff', reason: 'Health or clinical question', lines: [
      ['out', 'Hi {name}, thanks for your enquiry. It’s the team at Hyperbaric O2 Health (Demo), via our automated assistant. Happy to answer any questions here, or you can book a time: https://example.com/book/hyperbaric-demo Reply STOP to opt out.'],
      ['in', 'Is it safe if I have asthma?'],
      ['out', 'Good question for our team, as they’ll want to talk it through with you properly. Someone will text or call you back soon.'],
    ] },
  ];
  for (const [i, l] of open.entries()) {
    const sc = scripts[i];
    await q(`INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at)
             VALUES ($1, $2, 'sms', 'enquiry_sms', 'granted', $3, 'form', $4)`, [hbot, l.client_id, smsWording, l.created_at]);
    const conv = await one<{ id: string }>(
      `INSERT INTO conversations (clinic_id, client_id, lead_id, trigger, status, handoff_reason, booking_link_sent_at, created_at)
       VALUES ($1, $2, $3, 'enquiry', $4, $5, $6, $6) RETURNING id`,
      [hbot, l.client_id, l.lead_id, sc.status, sc.reason ?? null, l.created_at],
    );
    for (const [j, [dir, text]] of sc.lines.entries()) {
      const at = new Date(l.created_at.getTime() + (j + 1) * 60_000);
      await q(`INSERT INTO messages (clinic_id, client_id, channel, direction, body, purpose, status, conversation_id, author, flags, created_at, sent_at)
               VALUES ($1, $2, 'sms', $3, $4, 'transactional', $5, $6, $7, $8, $9, $9)`,
        [hbot, l.client_id, dir, text.replace('{name}', l.first_name), dir === 'in' ? 'received' : 'sent', conv.id,
         dir === 'in' ? 'client' : 'ai', dir === 'in' ? [] : ['test_mode'], at]);
    }
    if (sc.status === 'handoff') {
      await q(`INSERT INTO tasks (clinic_id, title, client_id, lead_id, origin, kind, channel, due_at, created_at, updated_at) VALUES ($1, $2, $3, $4, 'ai', 'needs_reply', 'sms', $5, $5, $5)`,
        [hbot, `Text back ${l.first_name}: ${sc.reason}`, l.client_id, l.lead_id, new Date(l.created_at.getTime() + 200_000)]);
    }
  }
}

// Missed-call text-back: on, with a made-up Tendwise number (ACMA fictional range), and two
// sample calls: a new caller the AI texted, and a private number that left a voicemail.
{
  await q(`UPDATE textback_settings SET missed_calls_enabled = true, forward_number = '+61755501234' WHERE clinic_id = $1`, [hbot]);
  const stage = await one<{ id: string }>(`SELECT id FROM pipeline_stages WHERE clinic_id = $1 AND NOT is_won AND NOT is_lost ORDER BY position LIMIT 1`, [hbot]);
  const at = new Date(now.getTime() - 5 * 3600_000);
  const caller = await one<{ id: string }>(
    `INSERT INTO clients (clinic_id, first_name, phone, phone_e164, source, created_at) VALUES ($1, 'New caller', '0491 570 156', '+61491570156', 'Phone call', $2) RETURNING id`, [hbot, at]);
  const lead = await one<{ id: string }>(
    `INSERT INTO leads (clinic_id, client_id, pipeline_stage_id, source, created_at, stage_changed_at) VALUES ($1, $2, $3, 'Missed call', $4, $4) RETURNING id`, [hbot, caller.id, stage.id, at]);
  const conv = await one<{ id: string }>(
    `INSERT INTO conversations (clinic_id, client_id, lead_id, trigger, status, booking_link_sent_at, created_at) VALUES ($1, $2, $3, 'missed_call', 'ai', $4, $4) RETURNING id`,
    [hbot, caller.id, lead.id, at]);
  const lines: [('in' | 'out'), string][] = [
    ['out', 'Hi, sorry we missed your call! It’s the team at Hyperbaric O2 Health (Demo), via our automated assistant. How can we help? You can also book here: https://example.com/book/hyperbaric-demo Reply STOP to opt out.'],
    ['in', 'Hi do you have anything Saturday morning? Its Jess'],
    ['out', 'Hi Jess! We’re open Saturday 8am to 1pm. You can see the free times and book here: https://example.com/book/hyperbaric-demo'],
  ];
  for (const [j, [dir, text]] of lines.entries()) {
    const t = new Date(at.getTime() + j * 90_000);
    await q(`INSERT INTO messages (clinic_id, client_id, channel, direction, body, purpose, status, conversation_id, author, flags, created_at, sent_at)
             VALUES ($1, $2, 'sms', $3, $4, 'transactional', $5, $6, $7, $8, $9, $9)`,
      [hbot, caller.id, dir, text, dir === 'in' ? 'received' : 'sent', conv.id, dir === 'in' ? 'client' : 'ai', dir === 'in' ? [] : ['test_mode'], t]);
  }
  await q(`INSERT INTO missed_calls (clinic_id, call_sid, from_e164, client_id, conversation_id, outcome, created_at) VALUES ($1, 'CAdemo0001', '+61491570156', $2, $3, 'texted', $4)`,
    [hbot, caller.id, conv.id, at]);
  const pat = new Date(now.getTime() - 26 * 3600_000);
  await q(`INSERT INTO missed_calls (clinic_id, call_sid, outcome, recording_seconds, voicemail_text, created_at) VALUES ($1, 'CAdemo0002', 'private', 14, $2, $3)`,
    [hbot, 'Hi it’s Pat, just wanting to know if you do gift vouchers. Call me on oh four nine one five seven oh, three one one. Thanks.', pat]);
  await q(`INSERT INTO tasks (clinic_id, title, origin, kind, channel, due_at, created_at, updated_at) VALUES ($1, 'Missed call from a private number (voicemail: Pat, gift vouchers)', 'ai', 'needs_reply', 'call', $2, $2, $2)`, [hbot, pat]);
}

// "Bookings won": earlier text-back chats with newcomers. Most booked within a few days (their first
// booking is the one the seed already made), a few never booked. No rand() here.
{
  const firsts = await q<{ client_id: string; first_name: string; booked_at: Date; lead_id: string | null }>(
    `SELECT DISTINCT ON (c.id) c.id AS client_id, c.first_name, b.created_at AS booked_at,
            (SELECT l.id FROM leads l WHERE l.client_id = c.id ORDER BY l.created_at LIMIT 1) AS lead_id
     FROM clients c JOIN bookings b ON b.client_id = c.id AND b.status <> 'cancelled'
     WHERE c.clinic_id = $1 AND (c.phone_e164 LIKE '+614%' OR c.email IS NOT NULL)
       AND c.source IN ('Google', 'Instagram or Facebook', 'Phone enquiry', 'Walked or drove past', 'Fresha')
       AND NOT EXISTS (SELECT 1 FROM conversations cv WHERE cv.client_id = c.id)
     ORDER BY c.id, b.created_at`, [hbot],
  );
  const recentFirsts = firsts
    .filter((f) => f.booked_at.getTime() > now.getTime() - 80 * DAY && f.booked_at.getTime() < now.getTime() - 2 * 3600_000)
    .sort((a, b) => b.booked_at.getTime() - a.booked_at.getTime())
    .filter((_, i) => i % 3 !== 2)
    .slice(0, 12);
  const never = await q<{ client_id: string; first_name: string; created_at: Date; lead_id: string }>(
    `SELECT c.id AS client_id, c.first_name, l.created_at, l.id AS lead_id
     FROM leads l JOIN clients c ON c.id = l.client_id
     WHERE l.clinic_id = $1 AND (c.phone_e164 LIKE '+614%' OR c.email IS NOT NULL)
       AND l.created_at > now() - interval '60 days' AND l.created_at < now() - interval '1 day'
       AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.client_id = c.id AND b.status <> 'cancelled')
       AND NOT EXISTS (SELECT 1 FROM conversations cv WHERE cv.client_id = c.id)
     ORDER BY l.created_at DESC LIMIT 8`, [hbot],
  );
  const hoursBefore = [3, 20, 1.5, 46, 6, 90, 26, 4, 140, 10, 30, 2];
  const smsWording = 'Text me a reply about this enquiry. Replies may come from Hyperbaric O2 Health (Demo)’s automated assistant, and I can reply STOP at any time.';
  const link = 'https://example.com/book/hyperbaric-demo';
  const chat = async (p: { client_id: string; first_name: string; lead_id: string | null }, trigger: 'enquiry' | 'missed_call', at: Date, booked: boolean, n: number) => {
    // Texting needs a mobile: people without one get a fictional number (another person may share it,
    // as families do; their different emails keep them apart).
    const m = FICTION_MOBILES[(n * 7) % FICTION_MOBILES.length];
    await q(`UPDATE clients SET phone = $2, phone_e164 = $3 WHERE id = $1 AND phone_e164 IS NULL`, [p.client_id, m, normalizeAuPhone(m)]);
    await q(`UPDATE clients SET created_at = least(created_at, $2) WHERE id = $1`, [p.client_id, new Date(at.getTime() - 60_000)]);
    if (p.lead_id) await q(`UPDATE leads SET created_at = least(created_at, $2), source = CASE WHEN $3 THEN 'Missed call' ELSE source END WHERE id = $1`,
      [p.lead_id, at, trigger === 'missed_call']);
    if (trigger === 'enquiry') {
      await q(`INSERT INTO consents (clinic_id, client_id, channel, purpose, status, wording_shown, captured_via, captured_at)
               VALUES ($1, $2, 'sms', 'enquiry_sms', 'granted', $3, 'form', $4)`, [hbot, p.client_id, smsWording, at]);
    }
    const conv = await one<{ id: string }>(
      `INSERT INTO conversations (clinic_id, client_id, lead_id, trigger, status, booking_link_sent_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'ai', $5, $5, $5) RETURNING id`, [hbot, p.client_id, p.lead_id, trigger, at]);
    if (trigger === 'missed_call') {
      await q(`INSERT INTO missed_calls (clinic_id, call_sid, from_e164, client_id, conversation_id, outcome, created_at)
               SELECT $1, $2, phone_e164, id, $3, 'texted', $4 FROM clients WHERE id = $5`, [hbot, `CAdemoWon${n}`, conv.id, at, p.client_id]);
    }
    const lines: [('in' | 'out'), string][] = trigger === 'missed_call'
      ? [['out', `Hi, sorry we missed your call! It’s the team at Hyperbaric O2 Health (Demo), via our automated assistant. How can we help? You can also book here: ${link} Reply STOP to opt out.`],
         ['in', n % 2 ? 'Hi, wanting to try a session this week. What times have you got?' : 'Was calling about prices for the chamber'],
         ['out', n % 2 ? `Hi ${p.first_name}! You can see the free times and book here: ${link}` : `A 30 minute session is $55 and a 50 minute one is $105. Book here: ${link}`],
         ...(booked ? [['in', 'Booked, thanks'] as ['in', string]] : [])]
      : [['out', `Hi ${p.first_name}, thanks for your enquiry. It’s the team at Hyperbaric O2 Health (Demo), via our automated assistant. Happy to answer any questions here, or you can book a time: ${link} Reply STOP to opt out.`],
         ['in', n % 2 ? 'Do you have packs?' : 'How long does the first visit take?'],
         ['out', n % 2 ? 'Yes: a 10-pack for $800 (valid 12 months), or buy 5 sessions and get the 6th free for $525.' : 'Allow about an hour for your first visit: a short chat with Matt, then your session.'],
         ...(booked ? [['in', 'Great, just booked online'] as ['in', string]] : [])];
    for (const [j, [dir, text]] of lines.entries()) {
      const t = new Date(at.getTime() + (j + 1) * 70_000);
      await q(`INSERT INTO messages (clinic_id, client_id, channel, direction, body, purpose, status, conversation_id, author, flags, created_at, sent_at)
               VALUES ($1, $2, 'sms', $3, $4, 'transactional', $5, $6, $7, $8, $9, $9)`,
        [hbot, p.client_id, dir, text, dir === 'in' ? 'received' : 'sent', conv.id, dir === 'in' ? 'client' : 'ai', dir === 'in' ? [] : ['test_mode'], t]);
    }
  };
  for (const [i, f] of recentFirsts.entries()) {
    await chat(f, i % 3 === 1 ? 'missed_call' : 'enquiry', new Date(f.booked_at.getTime() - hoursBefore[i] * 3600_000), true, i);
  }
  for (const [i, nv] of never.entries()) {
    await chat(nv, i % 2 ? 'missed_call' : 'enquiry', nv.created_at, false, 20 + i);
  }
}

// Card payments from the clinic's (pretend) NAB machine for the last three weeks: most matched to their
// appointment or pack sale, a few waiting on the Payments page (a gift voucher, a product, a tie).
{
  const cards = ['Visa', 'Mastercard', 'eftpos', 'Visa', 'Amex'];
  const since = new Date(now.getTime() - 21 * DAY);
  const paidBookings = await q<{ id: string; client_id: string; ends_at: Date; price_cents: number }>(
    `SELECT id, client_id, ends_at, price_cents FROM bookings WHERE clinic_id = $1 AND status = 'completed'
       AND price_cents IS NOT NULL AND starts_at >= $2 AND ends_at < $3`, [hbot, since, now],
  );
  let n = 0;
  const pay = async (at: Date, cents: number, match: { client: string; booking?: string; pack?: string } | null) => {
    n++;
    await q(
      `INSERT INTO payments (clinic_id, provider, external_id, paid_at, amount_cents, card_type, card_last4, terminal, client_id, booking_id, pack_purchase_id, matched)
       VALUES ($1, 'nab', $2, $3, $4, $5, $6, 'T0000001', $7, $8, $9, $10)`,
      [hbot, `DEMO-NAB-${n}`, at, cents, cards[n % cards.length], String(1000 + ((n * 7919) % 9000)),
       match?.client ?? null, match?.booking ?? null, match?.pack ?? null, match ? 'auto' : null],
    );
  };
  for (const b of paidBookings) {
    if (chance(0.06)) continue; // paid cash
    await pay(new Date(b.ends_at.getTime() + (2 + Math.floor(rand() * 10)) * 60000), b.price_cents, { client: b.client_id, booking: b.id });
  }
  const packs = await q<{ id: string; client_id: string; purchased_at: Date; price_cents: number }>(
    `SELECT id, client_id, purchased_at, price_cents FROM pack_purchases WHERE clinic_id = $1 AND purchased_at >= $2 AND purchased_at < $3`, [hbot, since, now],
  );
  for (const pk of packs) await pay(new Date(pk.purchased_at.getTime() + 3 * 60000), pk.price_cents, { client: pk.client_id, pack: pk.id });
  // Waiting for a person: a gift voucher, a product sale, and one with no booking at that time.
  await pay(new Date(now.getTime() - 2 * DAY - 3 * 3600_000), 15000, null);
  await pay(new Date(now.getTime() - 4 * DAY - 5 * 3600_000), 3500, null);
  await pay(new Date(now.getTime() - 1 * DAY - 2 * 3600_000), 10500, null);
  await q(`INSERT INTO tasks (clinic_id, title, origin, kind, due_at) VALUES ($1, 'Match 3 card payments to clients (Payments page)', 'automation', 'general', now())`, [hbot]);
}

// Website form snippet for the demo clinic.
await q(`INSERT INTO web_widgets (clinic_id, type, settings) VALUES ($1, 'form', $2)`, [hbot, {
  heading: 'Book your first session', intro: 'Questions first? Leave your details and we’ll call you back the same day.', show_reviews: true,
}]);


// ───────────────────────── Plans and the founder console ─────────────────────────
// The pilot clinic is free; Northside is on its free month. A few more made-up
// signups in different states so the founder console has something to show.
await q(`INSERT INTO subscriptions (clinic_id, tier, billing_cycle, price_cents, status) VALUES ($1, 'growth', 'monthly', 0, 'comped')`, [hbot]);
await q(`INSERT INTO sessions (token_hash, user_id, active_clinic_id, mfa_passed, last_seen_at, created_at, revoked_at) VALUES (encode(gen_random_bytes(16), 'hex'), $1, $2, true, now() - interval '1 day', now() - interval '1 day', now())`, [hbotOwner, hbot]);
await q(`INSERT INTO founder_notes (clinic_id, kind, body, created_by, created_at) VALUES ($1, 'meeting', 'Demo: pilot clinic, free while we build. Weekly catch-up.', $2, now() - interval '6 days')`, [hbot, adminId]);
await q(`INSERT INTO subscriptions (clinic_id, tier, billing_cycle, price_cents, status, trial_ends_at, created_at)
         VALUES ($1, 'growth', 'monthly', 34900, 'trialing', now() + interval '12 days', now() - interval '18 days')`, [cryo]);
await q(`INSERT INTO sessions (token_hash, user_id, active_clinic_id, mfa_passed, last_seen_at, created_at) VALUES (encode(gen_random_bytes(16), 'hex'), $1, $2, true, now() - interval '2 days', now() - interval '2 days')`, [cryoOwner, cryo]);
await q(`INSERT INTO founder_notes (clinic_id, kind, body, created_by, created_at) VALUES ($1, 'call', 'Demo: called the owner, set-up call booked. Uses Fresha; wants the float reminders.', $2, now() - interval '16 days')`, [cryo, adminId]);

type DemoSignup = {
  name: string; type: string; word: string; booking: string; source: string; owner: string; email: string; phone: string;
  daysAgo: number; tier: string; cycle: 'monthly' | 'annual'; status: string; trialLeft?: number; paidDaysAgo?: number;
  cancelledDaysAgo?: number; reason?: string; card?: boolean; loginDaysAgo?: number; feedDaysAgo?: number;
  bookings?: number; contacted?: string; mfa?: boolean; task?: [string, number];
};
const signups: DemoSignup[] = [
  { name: 'Coastal Physio Co (Demo)', type: 'physio', word: 'room', booking: 'cliniko', source: 'instagram', owner: 'Riley Tan', email: 'riley@coastalphysio.demo', phone: '0491 570 157', daysAgo: 0, tier: 'growth', cycle: 'monthly', status: 'trialing', trialLeft: 31, loginDaysAgo: 0, mfa: true },
  { name: 'Pure Form Pilates (Demo)', type: 'pilates', word: 'studio', booking: 'mindbody', source: 'website', owner: 'Jordan Hale', email: 'jordan@pureform.demo', phone: '0491 570 158', daysAgo: 9, tier: 'starter', cycle: 'monthly', status: 'trialing', trialLeft: 22, loginDaysAgo: 1, feedDaysAgo: 0, bookings: 60, mfa: true, contacted: 'Demo: welcome call done. Mindbody export uploaded together; wants the website form next.', task: ['Send Pure Form the website form guide', 1] },
  { name: 'Align Chiro Hub (Demo)', type: 'chiro', word: 'room', booking: 'nookal', source: 'search', owner: 'Casey Ng', email: 'casey@alignchiro.demo', phone: '0491 570 159', daysAgo: 27, tier: 'growth', cycle: 'annual', status: 'trialing', trialLeft: 4, loginDaysAgo: 12, feedDaysAgo: 6, bookings: 35, mfa: true, contacted: 'Demo: set-up call. Nookal export imported.' },
  { name: 'Glow Skin Studio (Demo)', type: 'aesthetics', word: 'room', booking: 'timely', source: 'referral', owner: 'Morgan Lee', email: 'morgan@glowskin.demo', phone: '0491 571 266', daysAgo: 72, tier: 'growth', cycle: 'monthly', status: 'active', paidDaysAgo: 41, card: true, loginDaysAgo: 0, feedDaysAgo: 0, bookings: 180, mfa: true, contacted: 'Demo: monthly check-in. Happy; asked about Stripe deposits.' },
  { name: 'Kneaded Massage (Demo)', type: 'massage', word: 'room', booking: 'fresha', source: 'supplier', owner: 'Alex Rowe', email: 'alex@kneaded.demo', phone: '0491 571 491', daysAgo: 120, tier: 'starter', cycle: 'annual', status: 'active', paidDaysAgo: 89, card: true, loginDaysAgo: 3, feedDaysAgo: 1, bookings: 140, mfa: true, contacted: 'Demo: renewed annual.' },
  { name: 'Back In Motion Osteo (Demo)', type: 'osteo', word: 'room', booking: 'cliniko', source: 'event', owner: 'Taylor Brooks', email: 'taylor@backinmotion.demo', phone: '0491 571 804', daysAgo: 110, tier: 'starter', cycle: 'monthly', status: 'cancelled', paidDaysAgo: 80, cancelledDaysAgo: 12, reason: 'Too busy to finish set-up; went back to spreadsheets', card: true, loginDaysAgo: 20, bookings: 0, mfa: true, contacted: 'Demo: exit call. Might come back in the new year.' },
];
for (const d of signups) {
  const id = (await one<{ id: string }>(
    `INSERT INTO clinics (name, timezone, plan, status, clinic_type, space_word, booking_system, signup_source, contact_phone, created_at)
     VALUES ($1, 'Australia/Brisbane', $2, $3, $4, $5, $6, $7, $8, now() - make_interval(days => $9)) RETURNING id`,
    [d.name, d.tier, d.status === 'trialing' ? 'trial' : 'active', d.type, d.word, d.booking, d.source, d.phone, d.daysAgo],
  )).id;
  await asClinic(id);
  const owner = await makeUser(d.email, d.owner);
  await q(`UPDATE users SET mfa_enabled = $2 WHERE id = $1`, [owner, !!d.mfa]);
  await q(`INSERT INTO memberships (clinic_id, user_id, role, created_at) VALUES ($1, $2, 'owner', now() - make_interval(days => $3))`, [id, owner, d.daysAgo]);
  const price = d.status === 'comped' ? 0 : (d.tier === 'starter' ? 24900 : d.tier === 'growth' ? 34900 : 54900) * (d.cycle === 'annual' ? 10 : 1);
  await q(
    `INSERT INTO subscriptions (clinic_id, tier, billing_cycle, price_cents, status, trial_ends_at, paid_since, card_on_file, cancelled_at, cancel_reason, created_at)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::int IS NULL THEN NULL ELSE now() + make_interval(days => $6::int) END,
             CASE WHEN $7::int IS NULL THEN NULL ELSE now() - make_interval(days => $7::int) END, $8,
             CASE WHEN $9::int IS NULL THEN NULL ELSE now() - make_interval(days => $9::int) END, $10, now() - make_interval(days => $11))`,
    [id, d.tier, d.cycle, price, d.status, d.trialLeft ?? null, d.paidDaysAgo ?? null, !!d.card, d.cancelledDaysAgo ?? null, d.reason ?? null, d.daysAgo],
  );
  if (d.loginDaysAgo !== undefined) {
    await q(`INSERT INTO sessions (token_hash, user_id, active_clinic_id, mfa_passed, last_seen_at, created_at, revoked_at)
             VALUES (encode(gen_random_bytes(16), 'hex'), $1, $2, true, now() - make_interval(days => $3), now() - make_interval(days => $3), now())`, [owner, id, d.loginDaysAgo]);
  }
  if (d.feedDaysAgo !== undefined) {
    await q(`INSERT INTO integrations (clinic_id, type, status, last_sync_at) VALUES ($1, $2, 'connected', now() - make_interval(days => $3))`,
      [id, ['cliniko', 'mindbody', 'nookal'].includes(d.booking) ? d.booking : 'fresha', d.feedDaysAgo]);
  }
  if (d.bookings) {
    const loc = (await one<{ id: string }>(`INSERT INTO locations (clinic_id, name, open_hours) VALUES ($1, 'Main clinic', $2) RETURNING id`, [id, OPEN_HOURS])).id;
    void loc;
    const clientIds: string[] = [];
    for (let i = 0; i < Math.ceil(d.bookings / 4); i++) {
      const p = fakePerson(500 + i);
      clientIds.push((await one<{ id: string }>(`INSERT INTO clients (clinic_id, first_name, last_name) VALUES ($1, $2, $3) RETURNING id`, [id, p.first, p.last])).id);
    }
    for (let i = 0; i < d.bookings; i++) {
      const at = new Date(now.getTime() - Math.floor(rand() * 29) * DAY);
      await q(`INSERT INTO bookings (clinic_id, client_id, starts_at, ends_at, status, price_cents) VALUES ($1, $2, $3, $4, 'completed', 9000)`,
        [id, clientIds[i % clientIds.length], at, new Date(at.getTime() + 3600000)]);
    }
  }
  if (d.status === 'active' || d.status === 'trialing') {
    const stage = (await one<{ id: string }>(`INSERT INTO pipeline_stages (clinic_id, name, position) VALUES ($1, 'New enquiry', 0) RETURNING id`, [id])).id;
    await q(`INSERT INTO leads (clinic_id, client_id, pipeline_stage_id, created_at) SELECT $1, id, $2, now() - interval '3 days' FROM clients WHERE clinic_id = $1 LIMIT 4`, [id, stage]);
  }
  if (d.contacted) {
    await q(`INSERT INTO founder_notes (clinic_id, kind, body, created_by, created_at) VALUES ($1, 'call', $2, $3, now() - make_interval(days => $4))`,
      [id, d.contacted, adminId, Math.max(0, d.daysAgo - 2)]);
  }
  if (d.task) {
    await q(`INSERT INTO founder_tasks (clinic_id, title, due_on, created_by) VALUES ($1, $2, (now() + make_interval(days => $3))::date, $4)`, [id, d.task[0], d.task[1], adminId]);
  }
}
await q(`INSERT INTO founder_tasks (title, due_on, created_by) VALUES ('Demo: post the signup link in the Instagram bio', current_date, $1)`, [adminId]);

await q(`INSERT INTO feedback (clinic_id, user_id, page, message) VALUES ($1, $2, '/dashboard', 'Demo: would love the Monday summary emailed to me.')`, [hbot, hbotOwner]);
await q('COMMIT');
await client.end();

// Draft today's automated messages the way the app does: as crm_app, inside the clinic.
let drafted = 0;
if (process.env.DATABASE_URL) {
  const app = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await app.connect();
  await app.query('BEGIN');
  await app.query("SELECT set_config('app.clinic_id', $1, true)", [hbot]);
  const r = await runAutomations({
    query: async (sql, params) => (await app.query(sql, params)).rows,
    one: async (sql, params) => (await app.query(sql, params)).rows[0] ?? null,
  }, hbot);
  await app.query('COMMIT');
  await app.end();
  drafted = r.drafted;
}

console.log(`Seeded demo data (${bookingCount} bookings for the hyperbaric demo clinic, ${drafted} messages waiting for approval).

Sign in at /login with password "${DEMO_PASSWORD}":
  owner@hbot.demo        Owner, Hyperbaric O2 Health (Demo)   (2FA set-up required on first sign-in)
  marketing@hbot.demo    Marketing role in both demo clinics  (no contact details, no revenue)
  owner@northside.demo   Owner of the second demo clinic
  admin@crm.demo         Super-admin console                  (2FA set-up required)
`);
void adminId;
