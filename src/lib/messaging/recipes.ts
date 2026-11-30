/**
 * The 10 pre-built automation recipes from the V1 spec. Clinics switch them on,
 * edit the wording and timing, and run each in approval mode first.
 *
 * `freshaSendsThis` marks messages Fresha already sends on its own (booking
 * confirmations, reminders, win-back and review links). For a Fresha clinic
 * those start switched off and the page warns before turning one on, so the
 * client doesn't get the same message twice.
 */

export type Channel = 'sms' | 'email';
export type Purpose = 'transactional' | 'marketing';

export interface Recipe {
  key: RecipeKey;
  name: string;
  /** Plain-English "when" for the automations page. */
  when: string;
  stopsIf: string;
  channel: Channel;
  purpose: Purpose;
  /** Default delays in hours after the trigger (several = one message each). */
  defaultDelaysHours: number[];
  freshaSendsThis: boolean;
  /** Send by email instead when the client has no mobile number. */
  emailFallback: boolean;
  defaultSubject: string;
  defaultBody: string;
}

export const RECIPE_KEYS = [
  'new_enquiry_reply', 'lead_follow_up', 'booking_confirmation', 'reminder', 'post_session',
  'review_request', 'first_visit_to_pack', 'pack_low', 'pack_expiring', 'win_back',
] as const;
export type RecipeKey = (typeof RECIPE_KEYS)[number];

export const RECIPES: Recipe[] = [
  {
    key: 'new_enquiry_reply', name: 'New enquiry reply',
    when: 'Someone sends an enquiry. Replies within a few minutes.',
    stopsIf: 'They have already booked.',
    channel: 'sms', purpose: 'transactional', defaultDelaysHours: [0], freshaSendsThis: false,
    emailFallback: true, defaultSubject: 'Thanks for your enquiry',
    defaultBody: 'Hi {first_name}, thanks for getting in touch with {clinic_name}. We’ll call you shortly. You can also book any time here: {booking_link}',
  },
  {
    key: 'lead_follow_up', name: 'Lead follow-up',
    when: 'An enquiry hasn’t booked. Day 1 and day 3, then a task for the owner.',
    stopsIf: 'They book or opt out.',
    channel: 'sms', purpose: 'marketing', defaultDelaysHours: [24, 72], freshaSendsThis: false,
    emailFallback: false, defaultSubject: 'Any questions about your first session?',
    defaultBody: 'Hi {first_name}, just checking in from {clinic_name}. Happy to answer any questions about your first session. Book here: {booking_link}',
  },
  {
    key: 'booking_confirmation', name: 'Booking confirmation + prep',
    when: 'A booking is made. Sent straight away with what to bring.',
    stopsIf: 'The booking is cancelled.',
    channel: 'sms', purpose: 'transactional', defaultDelaysHours: [0], freshaSendsThis: true,
    emailFallback: true, defaultSubject: 'You’re booked in',
    defaultBody: 'Hi {first_name}, you’re booked in at {clinic_name} for {service} on {booking_time}. Please arrive 10 minutes early.',
  },
  {
    key: 'reminder', name: 'Reminder',
    when: '24 hours before a booking.',
    stopsIf: 'The booking is cancelled.',
    channel: 'sms', purpose: 'transactional', defaultDelaysHours: [-24], freshaSendsThis: true,
    emailFallback: false, defaultSubject: 'See you tomorrow',
    defaultBody: 'Hi {first_name}, a reminder of your {service} at {clinic_name} on {booking_time}. See you then!',
  },
  {
    key: 'post_session', name: 'Post-session',
    when: '2 hours after a completed session, with a rebook link.',
    stopsIf: 'They have already rebooked.',
    channel: 'sms', purpose: 'transactional', defaultDelaysHours: [2], freshaSendsThis: false,
    emailFallback: false, defaultSubject: 'Thanks for coming in',
    defaultBody: 'Thanks for coming in today, {first_name}. When you’re ready for your next session, book here: {booking_link}',
  },
  {
    key: 'review_request', name: 'Review request',
    when: 'The day after a first visit, then every 5th visit.',
    stopsIf: 'They were asked in the last 90 days.',
    channel: 'sms', purpose: 'transactional', defaultDelaysHours: [20], freshaSendsThis: true,
    emailFallback: false, defaultSubject: 'How was your visit?',
    defaultBody: 'Hi {first_name}, how was your visit to {clinic_name}? We’d love your feedback: {review_link}',
  },
  {
    key: 'first_visit_to_pack', name: 'First visit to pack',
    when: 'Two days after a first session if they haven’t bought a pack.',
    stopsIf: 'They buy a pack.',
    channel: 'sms', purpose: 'marketing', defaultDelaysHours: [48], freshaSendsThis: false,
    emailFallback: true, defaultSubject: 'Save with a session pack',
    defaultBody: 'Hi {first_name}, thanks for your first session at {clinic_name}. Regulars save with a session pack. Ask us at your next visit, or book here: {booking_link}',
  },
  {
    key: 'pack_low', name: 'Pack running low',
    when: 'The day after a pack gets down to 2 sessions left.',
    stopsIf: 'They renew the pack.',
    channel: 'sms', purpose: 'transactional', defaultDelaysHours: [20], freshaSendsThis: false,
    emailFallback: false, defaultSubject: 'Your pack is running low',
    defaultBody: 'Hi {first_name}, you have {pack_credits} sessions left on your {clinic_name} pack. Reply or ask at the desk if you’d like to top up.',
  },
  {
    key: 'pack_expiring', name: 'Pack expiring',
    when: '30 days and 7 days before a pack with sessions left expires.',
    stopsIf: 'All sessions are used.',
    channel: 'sms', purpose: 'transactional', defaultDelaysHours: [-720, -168], freshaSendsThis: false,
    emailFallback: true, defaultSubject: 'Your pack is expiring soon',
    defaultBody: 'Hi {first_name}, your {clinic_name} pack has {pack_credits} sessions left and expires on {pack_expiry}. Book here so you don’t miss out: {booking_link}',
  },
  {
    key: 'win_back', name: 'Win-back',
    when: 'An active client hasn’t booked for 45 days, then again at 90.',
    stopsIf: 'They book or opt out.',
    channel: 'sms', purpose: 'marketing', defaultDelaysHours: [45 * 24, 90 * 24], freshaSendsThis: true,
    emailFallback: true, defaultSubject: 'We’d love to see you back',
    defaultBody: 'Hi {first_name}, it’s been a while! We’d love to see you back at {clinic_name}. Book here: {booking_link}',
  },
];

export const recipeByKey = (k: string) => RECIPES.find((r) => r.key === k);

export interface AutomationSettings {
  body?: string;
  subject?: string;
  delaysHours?: number[];
}

/** Recipe defaults with the clinic's edits on top. */
export function effectiveRecipe(r: Recipe, s: AutomationSettings = {}) {
  return {
    ...r,
    body: s.body?.trim() || r.defaultBody,
    subject: s.subject?.trim() || r.defaultSubject,
    delaysHours: s.delaysHours?.length ? s.delaysHours : r.defaultDelaysHours,
  };
}
