/**
 * "How did you hear about us?" The answers a client can pick on the website
 * form and staff can pick for phone and walk-in clients. Stored in
 * clients.source, so they line up with sources imported from Fresha.
 */
export const HEARD_FROM = [
  'Google', 'Instagram or Facebook', 'Friend or family', 'Health practitioner', 'Walked or drove past', 'Fresha', 'Other',
] as const;
export type HeardFrom = (typeof HEARD_FROM)[number];

export function asHeardFrom(v: unknown): HeardFrom | null {
  return HEARD_FROM.includes(v as HeardFrom) ? (v as HeardFrom) : null;
}

/** Values that record how a client reached us, not how they heard of us. */
export const NOT_ASKED = ['Website', 'Manual', 'Phone enquiry', 'Imported'];

export function sourceLabel(source: string | null): string {
  return !source || NOT_ASKED.includes(source) ? 'Not asked yet' : source;
}
