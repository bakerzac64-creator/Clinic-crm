# Clinic CRM

A multi-tenant growth CRM for Australian cash-pay recovery and wellness clinics (hyperbaric, cryo, IV, red light, float, rehab). It sits beside the clinic's booking system, pulls in contacts and bookings, and turns them into leads, follow-ups and an owner dashboard.

**Contact and booking data only.** No clinical notes, diagnoses, medications, Medicare/health-fund or card numbers. Built to be hosted in AWS Sydney (ap-southeast-2) so data stays in Australia.

This is the first slice of V1. See [What's in this slice](#whats-in-this-slice) and [What's next](#whats-next).

## Stack

| Layer | Choice |
|---|---|
| App | Next.js 15 (App Router, server actions), TypeScript, React 19 |
| Database | Postgres 16 with row-level security, plain SQL migrations, `pg` |
| Auth | Own implementation: scrypt passwords, TOTP 2FA (otplib), DB-backed sessions |
| Tests | Vitest: parsers, permissions, lifecycle, and RLS tests against a real database |
| Hosting | Docker image → ECS Fargate or App Runner + RDS in ap-southeast-2 ([docs/deploy-aws.md](docs/deploy-aws.md)) |

## Run it locally

```bash
docker compose up -d db              # or any local Postgres 16
cp .env.example .env                 # then set APP_ENCRYPTION_KEY (command is in the file)
npm install
npm run db:migrate                   # creates schema, RLS policies and the crm_app role
npm run db:seed                      # demo clinics with fake people
npm run dev                          # http://localhost:3000
npm test                             # needs a freshly seeded DB for the RLS/import tests
```

With docker compose, set `DATABASE_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5432/clinic_crm`.

### Throwaway online demo (Render)

`render.yaml` + [`demo/`](demo) run the app and its own Postgres in one free Render container, loaded with the fake demo clinics on every start (so it resets when Render restarts or wakes it). Fake data only, hosted outside Australia: never import real client files into it. Deploy: https://render.com/deploy?repo=https://github.com/bakerzac64-creator/Clinic-crm

### Demo logins

Password for all: `demo-pass-2026`

| Email | What you see |
|---|---|
| `owner@hbot.demo` | Owner of **Hyperbaric O2 Health (Demo)**: 3 chambers, 30 min $55 / 50 min $105, 10-pack $800, 5+1 $525. Asked to set up 2FA on first sign-in. |
| `marketing@hbot.demo` | Marketing role in both demo clinics. Picks a clinic; can't see client phone/email, revenue or imports. |
| `owner@northside.demo` | Owner of a second clinic, there to prove tenant isolation. |
| `admin@crm.demo` | Super-admin console: clinic counts and health only, no client data. 2FA required. |

All demo people are invented. Emails use `example.com`; mobiles use ACMA's 0491 570 xxx range reserved for fiction.

## What's in this slice

- **Multi-tenant data model**: the full V1 model (34 tables) in [`db/migrations`](db/migrations), including messaging, reviews, session pages and AI tables that later slices will use.
- **Tenant isolation in the database**: every clinic table has `clinic_id` and a Postgres RLS policy. The app connects as `crm_app` (no superuser, no BYPASSRLS) and sets `app.clinic_id` per transaction ([`src/lib/db.ts`](src/lib/db.ts)). A forgotten `WHERE` still can't leak another clinic's rows. Proven by [`tests/tenant-isolation.test.ts`](tests/tenant-isolation.test.ts).
- **Staff logins with roles and 2FA**: individual logins, five roles (owner, manager, front desk, marketing, practitioner) with per-user toggles ([`src/lib/permissions.ts`](src/lib/permissions.ts)). 2FA is mandatory for owners, managers and super-admins. Lockout after 5 failed attempts, 12-hour idle timeout, owners can see and revoke sessions. People can belong to several clinics.
- **Audit log**: append-only at the DB level (the app role has no UPDATE/DELETE). Sign-ins, failures, 2FA, imports, record and pipeline changes.
- **Super-admin console** (`/admin`): runs as the `crm_platform` role, which has no grants on any client table. It can only call functions that return clinic metadata and counts. Plus the in-app feedback inbox.
- **Staff invites** (`/settings/staff`, owners): invite by email with a role, get a one-time link (7 days; only its hash is stored). New people choose a name and password; people who already have a login sign in and come back to join. Owners change roles, flip the per-person switches (revenue, client phone/email, imports, dashboard), disable or remove people (signs them out of the clinic at once). The clinic always keeps one active owner, and nobody can change their own access.
- **Owner-granted support access** (`/settings/support`): the owner picks a support person, "look only" or "look and fix", 1 hour to 7 days, and a reason; they can end it any time. The support person sees the grant in `/admin` and opens the clinic with a banner. Support never gets client phone/email, revenue, staff, settings or exports. "Look only" runs every query in a `READ ONLY` transaction, so the database refuses writes. Grants are capped at 7 days in the schema, and opening, leaving, granting and ending are all in the clinic's audit log.
- **Clients**: list, search, detail, create, edit. Duplicate detection on mobile and email. Lifecycle stage (Lead → First booking → Active → Lapsed → Lost) computed from bookings. Marketing consent per channel with the wording captured. The notes field warns on clinical wording.
- **Lead pipeline** (`/pipeline`): board with the default stages; move, mark lost, reopen. New online bookers land in "Booked first session" automatically.
- **Owner dashboard**: utilisation vs the 75% gate (chamber-hours booked ÷ open hours × chambers), this week vs last week vs 8 weeks ago, 9-week trend, lead→first booking and first visit→pack conversion, leads by source, lifecycle counts, won-back clients, packs and credits, referrals per partner. Revenue only for roles allowed to see it.
- **Automations and messages** (`/automations`, `/messages`): the 10 recipes from the spec (enquiry reply, lead follow-up, booking confirmation, reminder, post-session, review request, first visit to pack, pack low, pack expiring, win-back). Each checks consent per channel and purpose, moves sends out of 8 pm–8 am clinic time, caps marketing at one per person per 7 days, adds the clinic name and "Reply STOP" to marketing, falls back to email when there's no mobile, and holds wording with health claims for review. Every run is idempotent (one run per client per trigger). Recipes Fresha already sends start off for Fresha clinics. Approval mode is the default: drafts wait in `/messages`, approval re-checks the trigger, and the client record shows the history. **Nothing is sent yet**: approved messages wait in an outbox until an SMS/email provider is connected. A scheduler can call `POST /api/cron/automations` with `CRON_SECRET`; owners also have "Check now".
- **Reviews** (`/reviews`, public `/r/<token>`): the review request automation gives each person their own link. The page shows everyone the same thing, a Google review button (when the clinic has saved its link) and an optional private note with a rating, so nobody is steered away from Google because of a low score (no review gating). Ratings of 3 or less add a call-back task. With the person's permission, a note becomes a testimonial. Testimonials, including ones pasted in from Google or Facebook, go through a wording check for clinical content (symptoms, results, comparisons, other practitioners, treatment descriptions). A flagged one can only be shown as an excerpt made of the reviewer's own sentences, word for word, that pass. The database refuses to publish a flagged or unconsented testimonial. Showing them on the clinic's website comes with the website plug-in.
- **Website form** (`/settings/website`, public `/w/<key>`, `/embed.js`): one `<script>` snippet puts an enquiry form, the booking button and approved testimonials on the clinic's own site (in an iframe that sizes itself). Each enquiry becomes a client (or matches an existing one by email or mobile), one open lead in the first pipeline stage, a task to reply, and marketing consent with the exact wording when ticked. utm tags and the page are kept. Messages that read as health details are not stored. Spam: hidden honeypot field, a signed timer (forms sent within 3 seconds are ignored), and 5 enquiries per address per hour. Owners can make a new snippet if one gets abused. In the demo, "See it on a sample website" shows it on a pretend clinic page (`/demo-site`, DEMO_MODE only).
- **Session pages** (`/session-pages`, public `/s/<token>` and `/p/<key>`): a short "what to expect" page per service, with a default page for the rest. Booking confirmations and reminders from the CRM add a personal link that shows the client's first name and booking time, offers "Add to calendar" (`.ics`) and "Change booking", and counts opens. Each live page also has one shareable link a Fresha clinic can paste into Fresha's own confirmation text. Pages are plain text (headings, paragraphs, lists; never HTML). A page with outcome claims (cure, heal, guaranteed …) can't go live, and the database enforces it. Clinical words such as "pregnant" are allowed for safety notes but shown as a reminder. Personal links expire 14 days after the booking.
- **Calendar** (`/calendar`): the week's booked and completed appointments from the booking sync, Monday to Sunday in the clinic's timezone, with previous and next week and jump-to-day links. Each one shows the time, client, service and chamber, a first-visit badge, pack sessions left, what they asked about on the website, and their mobile and email as tap-to-call and email links (for staff allowed to see contact details). Switch between Day and Week, and between List and a time Grid (hour rows, day columns, appointments as blocks at their times with overlapping chambers side by side, and a red line for now). The list shows seven columns on very wide screens and a day-by-day list otherwise. Each chamber, room and practitioner has its own colour. On a single day the grid has a column per chamber (practitioners only when they have bookings), with free gaps marked and closed hours shaded; the week grid shows free chamber time per day. **Free slots** lists each chamber's gaps (inside opening hours, at least as long as the shortest service, from now on) day by day, for whoever is ringing clients to fill them. The Dashboard opens with a "Today" card using the same views (Day and Grid to start).
- **Quick book** (`/book`, the "+ Book a client" button at the top of the menu on every screen, opens in a new tab so the task you were on stays put): find the caller (name, or mobile/email for staff who may see them) or add a new one (deduplicated on mobile and email), pick a free chamber gap over the next 7 days, then **Open Fresha** (the location's booking system link, set in Settings) to make the booking there, with **Copy details** for pasting. The CRM never creates the booking itself: the booking system stays the one diary, and the booking reaches the calendar through the booking email or the next import. "Booked it: remind me to check it came through" adds a task due at the booking time.
- **Follow-up first** (Dashboard): the dashboard opens with who to contact. *Due back* lists clients past 1.5× their usual gap between visits (3 weeks if they've had one visit) with nothing booked, pack holders first. *Unused pack sessions* lists clients with prepaid sessions left and nothing booked, soonest expiry first. *Empty slots* shows free chamber-hours for the next 7 days, linking to that day's calendar. Call and Text buttons open the phone's own dialler or messages app (staff who may see contact details only).
- **How did you hear about us?**: an optional question on the website form and a choice on the staff client forms, stored as the client's source (a real answer fills in a client who was never asked, but never overwrites one). The dashboard reports new clients per source over 8 weeks, with how many came in and bought a pack.
- **Parking directions** (Settings): up to 200 characters per location, added to CRM booking confirmations and reminders (`{parking}` to place it yourself) and shown on the "what to expect" pages. Clinics whose confirmations come from Fresha can paste the same text into Fresha's message.
- **Fresha monthly summary**: Fresha's "Monthly summary for … - <Month>" email (forwarded to the inbound address, or pasted on `/import`) is read into `monthly_summaries`: sales, appointments, average sale, occupancy, clients (new/returning), sales by channel and new clients by source, with Fresha's change on the month before. Team-member and review names are skipped. The dashboard shows the latest month with those changes, and this month so far from bookings.
- **Assistant on every screen** (the "Ask" button, bottom right): Claude answers "how do I…" questions from a built-in guide to the CRM, and questions about the clinic from six read-only lookups (appointments, the follow-up list, dashboard numbers, client search, pipeline, messages awaiting approval). It knows which screen it was opened on and offers starter questions for it. Lookups run as the signed-in person inside their clinic's row-level security, and only the ones their role allows are offered (no revenue without the revenue switch). The model sees clients as first name and last initial with a link to the record; never phone numbers, emails, surnames, notes, message wording or feedback. It can't change anything. It won't give clinical advice and keeps AHPRA and Spam Act rules in mind. Each question is in the audit log (screen, lookups used, model; not the text). 40 questions per person per hour. Set `ANTHROPIC_API_KEY` to switch it on (`ANTHROPIC_MODEL` optional, default `claude-opus-5-5`); without it the panel says it isn't set up and nothing else changes.
- **AI text-back** (AI text-back in the menu, owners only): website enquirers who tick "text me a reply" get a text within seconds, and the AI answers their questions from FAQ answers the owner has approved, then sends the booking link. Incoming texts are sorted first: STOP opts them out of every text, and emergencies, health questions, complaints and requests for a person go straight to staff as a to-do without the AI answering. AI drafts are checked for outcome claims, clinical words, stray links and phone numbers, then by a second AI call, and held back (shown dashed on the client page) if anything fails. A staff reply silences the AI on that conversation for 24 hours, and staff can pause it. Each clinic connects its own Mobile Message account (we don't resell SMS) and pastes two webhook links into Mobile Message; without one the clinic is in test mode, nothing is sent, and staff can reply as the client on the client page to try it. Needs `ANTHROPIC_API_KEY` for AI answers (`TEXTBACK_MODEL` optional, default `claude-haiku-5-5`); without it the intro text still goes and every reply goes to staff.
- **Bookings won** (Dashboard box, drill-down at `/dashboard/bookings-won`): the sales proof for the text-back. A chat (the instant text to a website enquiry or a missed call) wins a booking when the person had never booked before and their first booking was made within 14 days of it. People are matched by their record, or any record with the same email or mobile (unless the emails differ), so a separate Fresha record still counts. "Booked" is when the booking was made: the online-booking email, or Fresha's created date in the appointments CSV (the import now keeps it). Revenue won is card payments matched to them since the chat, or completed sessions and packs at their prices where higher; staff without revenue access don't see it. Periods 7/30/90 days, 12 months, all.
- **Booking link and "needs a reply"**: when someone texts that they want to book (not change a booking), they get the clinic's booking link straight away, even when the AI is off or has no FAQ answers yet. If they ask again within 30 minutes of getting the link, a person takes over instead. Everything that needs a person (AI hand-overs, missed calls, voicemails, texts from unknown numbers) becomes a "needs a reply" item in the one to-do list (`/todo`), at most one open per person, and the bell in the top bar shows the count and the latest few. A staff text reply on the client page ticks it off. Phone-assistant hooks for later (`src/lib/voicebot/hooks.ts`): `wantsToBook` texts the link only after the caller says yes (recorded as consent with the exact question), `needsHuman` adds a call-back item.
- **Missed-call text-back** (same page): the clinic forwards unanswered, busy and unreachable calls to its Tendwise number (a Twilio number Tendwise owns; the page shows the phone codes). The caller hears a short greeting and can leave a voicemail, and gets a text straight away. New callers are added as a lead and the AI carries on the chat; existing clients get a plain "we'll call you back" text and the team gets a to-do. No text for private numbers, landlines, people who opted out, the clinic's no-text list (tick box on the client page) or anyone texted in the last 24 hours. Voicemail transcripts that sound like health details aren't kept. Point the Twilio number's voice webhook at the link on the page (POST). Needs `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`; without them the webhook answers 503, and test mode has a "Log a test missed call" button.
- **Fresha CSV importer** (`/import`): client list and appointments list exports. Columns are matched by name with aliases, so report-version differences don't break it. Only contact/booking fields are kept; Notes, Gender and every other column are dropped and listed back to the user. Re-imports are idempotent (bookings are keyed on Fresha's ref, so weekly exports can overlap). **Chambers**: the chamber comes from the Resource column or, for clinics that set chambers up as Fresha team members (the pilot does), the Team member column. Each Fresha name is remembered in `resource_aliases` with a best guess ("Chamber 2 Seated Hyperbaric Seated Chamber 2" → Chamber 2; a person's name → no chamber), and staff confirm or change it on `/import`. Changing one moves that name's past bookings too; booking emails follow the same mapping.
- **Fresha booking-email parser**: Fresha emails chosen addresses on online book / reschedule / cancel. Each clinic gets a private inbound address; In production mail arrives through Amazon SES in Sydney → SNS → `POST /api/inbound/ses` (signature- and topic-checked, set `SES_INBOUND_TOPIC_ARN`; see docs/deploy-aws.md). `POST /api/inbound/fresha/<token>` also takes raw MIME or `{subject, text, html}` from any other mail relay. New online bookers become a lead at "Booked first session". There is also a paste-to-test box on the import page.

## Fresha: how data gets in

Fresha has no API or webhooks for a small clinic, and the Data Connector costs A$415/location/month. The free route used here:

1. **Once**: Clients → Client list → Export → CSV → upload on `/import`.
2. **Weekly (or more often)**: Reports → Appointments list → Export CSV → upload. Overlapping ranges are fine. If chambers are set up as Fresha team members (as at the pilot clinic), the "Chamber N" in the team member name is used as the chamber.
3. **Live**: Settings → Scheduling → Booking options → Email notifications → add the clinic's CRM address shown on `/import`. Covers online bookings only; desk bookings arrive with the CSV.

Fresha already sends reminders, win-back and review-link messages, so automations in later slices must not duplicate them.

**To verify with real data:** the CSV column aliases and email patterns were written without a real export or notification to hand. Before the pilot, run one real clients export, one appointments export and a forwarded notification email through `/import` (the email box has a dry-run mode) and adjust [`src/lib/fresha/csv.ts`](src/lib/fresha/csv.ts) / [`email.ts`](src/lib/fresha/email.ts) and the fixtures.

## Layout

```
db/migrations/        0001 schema, 0002 roles + RLS + platform functions
scripts/              migrate.ts, seed.ts
src/lib/              db (tenant transactions), auth/, permissions, audit, lifecycle, dashboard, fresha/
src/app/(auth)/       login, 2FA, 2FA setup, clinic picker
src/app/(app)/        dashboard, clients, pipeline, import, settings, audit log
src/app/admin/        super-admin console
src/app/api/          inbound Fresha email webhook, health check
tests/                unit + database tests, Fresha fixtures
```

## Compliance notes (design brief, not legal advice)

- Treat every record as health information (Privacy Act / APPs). Data, backups and logs stay in ap-southeast-2 (APP 8).
- Contact and booking data only; importers drop everything else; notes warn on clinical words.
- Marketing consent is stored per channel with the wording shown; transactional and marketing are separate purposes (Spam Act).
- Testimonials on the clinic's own site: no clinical content (AHPRA testimonial guidance), shortened but never reworded, only with the reviewer's permission. Review requests are sent to everyone eligible, never filtered by how happy they are (Google policy, ACCC guidance).
- The assistant sends questions and minimal lookup results (first names, last initials, counts, dates) to Anthropic's API, which processes them outside Australia. Before real clinics use it: tell them in the privacy policy (APP 8), or switch to Claude on Amazon Bedrock in Sydney (ap-southeast-2).
- No standing support access: support can only enter a clinic during an owner's time-limited grant, without contact details or revenue.

## What's next

1. Connect sending: an AU SMS provider and SES Sydney, delivery status, two-way SMS inbox with STOP handling, one-off messages from the client page, and invite emails sent by the CRM.
2. Today screen (to-do inbox). Move the assistant to Claude on Bedrock Sydney for production, and let it draft messages for approval.
3. Cliniko adapter (real API) behind the same import interface.
4. **Fund-ready receipts (optional per clinic)** so clients can claim private health rebates themselves in their fund's app: a provider number and registration type per practitioner, a health fund item code per service, and receipts that show the provider's name and number, item code, date and amount paid. Off by default. Hyperbaric O2 Health won't use it (no registered practitioners), but clinics with physio or remedial massage staff would. No HICAPS/Tyro integration yet.

Fresha emails the reader understands (checked against real ones from the pilot clinic, 10 Dec 2026; fixtures are anonymised):
- **New appointment** (online booking): no labels and no booking ref. The booking is keyed on client + start time until the appointments CSV brings its ref, and a later cancellation email finds it the same way.
- **New client messages**: each message becomes a needs-a-reply to-do (channel "Fresha message"); staff reply in Fresha. The message text is kept on the to-do only, not in the email log.
- **Daily summary**: totals only, no appointment list, so it's logged and ignored. **Monthly summary**: saved as the dashboard baseline.
- Copies forwarded by hand ("Begin forwarded message", "Fwd:") are unwrapped first.
Still unseen: Fresha's real reschedule and cancellation wording (assumed to follow the New appointment layout).
