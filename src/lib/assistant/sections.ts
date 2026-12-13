/**
 * What the assistant knows about each screen. The how-to text is the first
 * thing it answers from (the Companion Pro lesson: "how do I…" questions are
 * most of what staff ask), and it only reaches for clinic data when the
 * question needs numbers or names.
 */

export const SECTION_KEYS = [
  'dashboard', 'calendar', 'clients', 'pipeline', 'messages', 'automations', 'reviews',
  'session-pages', 'import', 'settings', 'general',
] as const;
export type SectionKey = (typeof SECTION_KEYS)[number];

export const SECTION_LABELS: Record<SectionKey, string> = {
  dashboard: 'Dashboard',
  calendar: 'Calendar',
  clients: 'Clients',
  pipeline: 'Lead pipeline',
  messages: 'Messages',
  automations: 'Automations',
  reviews: 'Reviews',
  'session-pages': 'Session pages',
  import: 'Fresha import',
  settings: 'Settings',
  general: 'Clinic CRM',
};

/** Starter questions shown under the box, per screen. */
export const SUGGESTIONS: Record<SectionKey, string[]> = {
  dashboard: ['Who should I follow up this week?', 'How did this week compare with last week?', 'What does utilisation mean here?'],
  calendar: ['Who is coming in today?', 'Where are the empty slots this week?', 'How do I switch to the grid view?'],
  clients: ['Find a client by name', 'Who has unused pack sessions?', 'How do I add a client?'],
  pipeline: ['Which leads have been waiting longest?', 'How do I move a lead to another stage?'],
  messages: ['What is waiting for my approval?', 'Why was a message flagged?'],
  automations: ['Which automations does Fresha already cover?', 'How do I turn on the win-back message?'],
  reviews: ['How does the AHPRA check work?', 'How do I put a review on my website?'],
  'session-pages': ['What is a session page?', 'How do I edit what clients see before a session?'],
  import: ['How do I import my Fresha client list?', 'How do I set up the booking email forwarding?'],
  settings: ['How do I add a staff member?', 'Where do I add parking directions?'],
  general: ['What can you help with?'],
};

export function sectionFromPath(path: string | null | undefined): SectionKey {
  const first = String(path ?? '').split('?')[0].split('/').filter(Boolean)[0] ?? '';
  return (SECTION_KEYS as readonly string[]).includes(first) ? (first as SectionKey) : 'general';
}

/** The product guide. Kept stable so it can be cached with the system prompt. */
export const GUIDE = `
# Clinic CRM guide

The CRM sits beside the clinic's booking system (Fresha for now). Bookings and payments stay in Fresha; the CRM holds client contact records, leads, follow-up, messages and reviews. It never holds clinical notes.

## Dashboard (owners and managers)
- Follow up card: clients due back (past about 1.5 times their usual gap between visits, with no booking ahead; pack holders first), clients with unused pack sessions, and free room or chamber hours over the next 7 days. Each row has Call and Text buttons.
- Today card: today's appointments, with a Day/Week toggle and a List/Grid toggle.
- Monthly card: the latest Fresha monthly summary email (sales, appointments, average sale, occupancy, new and returning clients), plus this month so far from bookings (done and booked ahead).
- KPIs for this week, last week and 8 weeks ago: utilisation (booked room hours over open room hours; the target is 75% for 8 weeks), sessions, new leads, new clients, won-back clients, revenue (only for people allowed to see revenue) and packs sold.
- "How new clients heard about you, last 8 weeks": answers to the "How did you hear about us" question, with how many came in and how many bought a pack.

## Calendar
- Shows booked and completed appointments (cancelled and no-shows are hidden). Toggles at the top switch Day/Week and List/Grid. Arrows move between days or weeks; "Today" jumps back.
- Each room (or chamber, bed, studio) and practitioner has its own colour. On a single day the grid has one column per room, with free gaps marked "Free" in green and closed hours shaded; the week grid shows each day's free room time. A red line marks the current time.
- "Free slots" (next to List and Grid) lists each room’s free gaps day by day, at least as long as the shortest session, for ringing clients to fill them.
- Appointments come from Fresha via the CSV import and the booking notification emails; edit the booking itself in Fresha.

## Book a client (the "+ Book a client" button, top of the menu on every screen)
- Opens in a new tab so whatever you were doing stays put. 1) Find the caller by name (or mobile or email if your role can see them), or add a new caller. 2) Pick a free room gap over the next 7 days ("Later" for the week after). 3) "Open Fresha" opens the clinic's booking system to make the booking there; "Copy details" copies name, contact and slot.
- The booking is made in the booking system, never in the CRM, so there is one diary and online bookings can't double up. It shows on the calendar once the booking email or the next import arrives. "Booked it: remind me to check it came through" adds a task due at the booking time.
- The booking system link is set per location in Settings.

## Clients
- Search by name (or mobile and email if your role can see them); filter by stage (lead, first booking, active, lapsed after 45 days, lost after 180 days).
- "Add client" creates a record by hand. Ask "How did you hear about us" and pick the answer; it feeds the dashboard's source report.
- A client's page shows contact details (if your role allows), source, tags, notes, bookings, packs, messages and consent. Notes must be non-clinical: the screen warns on clinical wording.
- Duplicates are matched on mobile number and email.
- "Calls about their enquiry" on a client's page shows whether they said yes to a call (with the exact wording and when). "They asked not to be called" records an opt-out, which stops all calls at once.

## Lead pipeline
- Website enquiries and manual leads land in the first stage. The buttons on each lead card move it back or forward a stage, or mark it lost; won and lost stages close it.
- The lead follow-up automation texts on day 1 and day 3 and then creates a task for the owner.
- "Can call" on a lead card means they ticked the optional website box saying they're happy to be called about their enquiry, possibly by an AI assistant (never pre-ticked). "Don't call" means they asked not to be called. "Only people we can call" at the top filters the board to "Can call".
- Calls must only be about their enquiry, weekdays 9am to 8pm or Saturday 9am to 5pm (no Sundays or national public holidays). An AI caller must say it's an AI and offer a person.

## Messages
- Every automated SMS or email shows here. Drafts made by automations in approval mode wait as "pending approval": read, approve or reject each one.
- Messages are checked before sending: marketing messages need marketing consent and include an opt-out (Spam Act); quiet hours apply; outcome or cure wording is flagged (AHPRA).
- Sending needs an SMS provider and email sending connected. Until then messages stay queued.

## Automations
- Ten ready-made recipes: new enquiry reply, lead follow-up, booking confirmation + prep, reminder, post-session, review request, first visit to pack, pack running low, pack expiring and win-back.
- Each can be switched on, have its timing and wording edited, and run in approval mode (drafts wait in Messages) or send automatically.
- Fresha already sends booking confirmations, reminders, review requests and win-back messages, so those are marked "Fresha sends this"; turning both on would message clients twice.
- Merge fields include {first_name}, {clinic_name}, {service}, {booking_time}, {booking_link}, {review_link}, {pack_credits}, {pack_expiry} and {parking}.

## Reviews
- A review request links to a page where everyone sees the same thing: a "Leave a Google review" button and an optional private note with a rating. Nobody is steered away from Google because of a low rating (that would be review gating).
- Testimonials are checked against AHPRA advertising rules: wording about outcomes, cures or clinical results is flagged and can't be published on the website until it's edited or passes.

## Session pages
- A short "what to expect" page per service (one page can be the default for every service without its own). CRM booking confirmations and reminders add a personal link to it. The list shows links sent and pages opened in the last 30 days.

## Fresha import (owners and managers)
- Step 1: export the client list from Fresha (Clients, then Export as CSV) and upload it. Step 2: export appointments the same way. Re-importing updates records instead of duplicating them.
- Step 3: forward Fresha's online-booking notification emails (and the monthly summary email) to the clinic's own inbound address shown on the page. "Test the email reader" lets you paste an email to check it is read correctly.

## Settings
- Clinic details, opening hours, timezone, "Address and parking" (parking text is added to booking messages and session pages).
- Staff: invite people by email with a role (owner, manager, front desk, marketing, practitioner). Owners can switch a few permissions per person (see revenue, see phone and email, run imports, see the dashboard). Owners and managers must use two-factor sign-in.
- Website form: the enquiry form or embed code for the clinic's website.
- Support access: let the CRM's support team in for a limited time (read only, or read and fix). Support never sees phone numbers, emails or revenue.
- Audit log: every sign-in, change, import and message decision.
`.trim();
