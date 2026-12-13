/**
 * Tendwise serves any cash-pay wellness or allied-health clinic (not GP or
 * medical-doctor practices), so nothing on screen should assume hyperbaric.
 * Each clinic picks its type at signup, and the word its clients book into
 * ("room", "chamber", "bed"...), which the calendar and Book screens use.
 */

export const CLINIC_TYPES = [
  { key: 'physio', label: 'Physiotherapy', space: 'room' },
  { key: 'chiro', label: 'Chiropractic', space: 'room' },
  { key: 'osteo', label: 'Osteopathy', space: 'room' },
  { key: 'massage', label: 'Massage and myotherapy', space: 'room' },
  { key: 'aesthetics', label: 'Aesthetics, skin and beauty', space: 'room' },
  { key: 'recovery', label: 'Recovery and wellness (hyperbaric, float, sauna, cold plunge)', space: 'chamber' },
  { key: 'pilates', label: 'Pilates, yoga and movement', space: 'studio' },
  { key: 'acupuncture', label: 'Acupuncture and Chinese medicine', space: 'room' },
  { key: 'naturopathy', label: 'Naturopathy and nutrition', space: 'room' },
  { key: 'podiatry', label: 'Podiatry', space: 'room' },
  { key: 'psychology', label: 'Psychology and counselling', space: 'room' },
  { key: 'other', label: 'Another kind of wellness clinic', space: 'room' },
] as const;

export type ClinicType = (typeof CLINIC_TYPES)[number]['key'];
export const CLINIC_TYPE_KEYS = CLINIC_TYPES.map((t) => t.key) as ClinicType[];
export const clinicTypeLabel = (k: string | null | undefined) =>
  CLINIC_TYPES.find((t) => t.key === k)?.label.replace(/ \(.*\)$/, '') ?? 'Clinic';
export const isClinicType = (k: string): k is ClinicType => (CLINIC_TYPE_KEYS as string[]).includes(k);

/** What clients book into. Stored on clinics.space_word. */
export const SPACE_WORDS = {
  room: { one: 'room', many: 'rooms', label: 'Rooms' },
  chamber: { one: 'chamber', many: 'chambers', label: 'Chambers, pods or tanks' },
  bed: { one: 'bed', many: 'beds', label: 'Treatment beds or tables' },
  studio: { one: 'studio', many: 'studios', label: 'Studios or reformers' },
  suite: { one: 'suite', many: 'suites', label: 'Suites' },
} as const;
export type SpaceWord = keyof typeof SPACE_WORDS;
export const isSpaceWord = (w: string): w is SpaceWord => w in SPACE_WORDS;

export interface Terms {
  /** "room" */
  space: string;
  /** "rooms" */
  spaces: string;
  /** "Room" */
  Space: string;
  /** "Rooms" */
  Spaces: string;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function terms(word: string | null | undefined): Terms {
  const w = SPACE_WORDS[isSpaceWord(word ?? '') ? (word as SpaceWord) : 'room'];
  return { space: w.one, spaces: w.many, Space: cap(w.one), Spaces: cap(w.many) };
}

/** Booking systems a clinic may already use (signup question; drives setup help). */
export const BOOKING_SYSTEMS = [
  { key: 'fresha', label: 'Fresha' },
  { key: 'cliniko', label: 'Cliniko' },
  { key: 'nookal', label: 'Nookal' },
  { key: 'mindbody', label: 'Mindbody' },
  { key: 'timely', label: 'Timely' },
  { key: 'halaxy', label: 'Halaxy' },
  { key: 'jane', label: 'Jane' },
  { key: 'acuity', label: 'Acuity' },
  { key: 'other', label: 'Something else' },
  { key: 'none', label: 'Nothing yet (paper, phone or messages)' },
] as const;
export const bookingSystemLabel = (k: string | null | undefined) => BOOKING_SYSTEMS.find((b) => b.key === k)?.label ?? '—';

/** Australian states → timezone, for the signup form. */
export const AU_TIMEZONES = [
  { key: 'Australia/Brisbane', label: 'Queensland' },
  { key: 'Australia/Sydney', label: 'New South Wales or ACT' },
  { key: 'Australia/Melbourne', label: 'Victoria' },
  { key: 'Australia/Hobart', label: 'Tasmania' },
  { key: 'Australia/Adelaide', label: 'South Australia' },
  { key: 'Australia/Darwin', label: 'Northern Territory' },
  { key: 'Australia/Perth', label: 'Western Australia' },
  { key: 'Pacific/Auckland', label: 'New Zealand' },
] as const;
export const isKnownTimezone = (tz: string) => AU_TIMEZONES.some((t) => t.key === tz);

/** Where a signup came from (?src= on the signup link, or the form's question). */
export const SIGNUP_SOURCES = [
  { key: 'website', label: 'Tendwise website' },
  { key: 'instagram', label: 'Instagram' },
  { key: 'facebook', label: 'Facebook' },
  { key: 'referral', label: 'Another clinic told me' },
  { key: 'search', label: 'Google search' },
  { key: 'supplier', label: 'An equipment supplier' },
  { key: 'event', label: 'An event or expo' },
  { key: 'other', label: 'Somewhere else' },
] as const;
export const signupSourceLabel = (k: string | null | undefined) => SIGNUP_SOURCES.find((s) => s.key === k)?.label ?? k ?? '—';
