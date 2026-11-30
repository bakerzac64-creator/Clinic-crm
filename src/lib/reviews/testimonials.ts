/**
 * Wording check for testimonials a clinic wants to show on its own website.
 *
 * AHPRA's testimonial guidance allows reviews about the non-clinical side of a
 * visit (friendly staff, easy booking, clean rooms, parking, price) and does
 * not allow clinical content: symptoms or conditions, results of treatment,
 * or comparisons with other treatments or practitioners.
 *
 * This errs toward flagging. A flagged review can still be shown as an
 * excerpt made only of the reviewer's own sentences that pass, never reworded.
 * It is a guard rail for the owner, not legal advice.
 */
import { findClinicalWording } from '../clinical';

export type TestimonialFlag =
  | 'describes a health result'
  | 'mentions a symptom, condition or body part'
  | 'compares with other treatments or practitioners'
  | 'mentions medicine or another health practitioner'
  | 'describes the treatment itself';

const RULES: [RegExp, TestimonialFlag][] = [
  // Results and outcomes
  [/\b(cur(e|es|ed|ing)|heal(s|ed|ing)?|fix(ed|es)?|recover(y|ed|ing)?|reliev(e|ed|es)|relief|improv(e|ed|es|ement|ing)|reduc(e|ed|es|tion)|eas(ed|es)|disappear(ed)?|gone|healthier|life[- ]?chang\w*|miracle\w*|transform\w*|results?)\b/i, 'describes a health result'],
  [/\b(feel(ing)?|felt|sleep(ing)?|slept)\s+(so\s+|much\s+|a lot\s+)?(better|great|amazing|stronger|younger|normal|well)\b/i, 'describes a health result'],
  [/\b(so much|much|a lot|way|heaps|far) better\b|\bbetter (after|since)\b/i, 'describes a health result'],
  [/\b(helped|helps|worked|works)\s+(with\s+|for\s+|on\s+)?(my|me|her|his|their|our)\b/i, 'describes a health result'],
  [/\b(no more|free of|got rid of|back to (normal|work|full|my|running|training|sport))\b/i, 'describes a health result'],
  // Symptoms, conditions, body
  [/\b(pain\w*|ache\w*|aching|sore(ness)?|stiff(ness)?|swell\w*|inflam\w*|bruis\w*|scar\w*|migraine\w*|headache\w*|fatigue\w*|tired(ness)?|insomnia|sleep|energy|mood|brain fog|long covid|covid|infection\w*|illness\w*|disease\w*|disorder\w*|syndrome\w*|chronic)\b/i, 'mentions a symptom, condition or body part'],
  [/\b((my|lower|upper|bad|sore) back|neck|knee|knees|shoulder\w*|hip|hips|ankle\w*|wrist\w*|elbow\w*|foot|feet|leg|legs|arm|arms|joint\w*|muscle\w*|tendon\w*|ligament\w*|spine|skin|brain|lungs?|heart|body)\b/i, 'mentions a symptom, condition or body part'],
  // Comparisons
  [/\b(better than|best (clinic|treatment|therapy|in)|only (thing|treatment|place) that|nothing else|tried everything|after years of|unlike other|more than any)\b/i, 'compares with other treatments or practitioners'],
  // Medicine and other practitioners
  [/\b(doctor\w*|gp|specialist\w*|physio\w*|chiro\w*|surgeon\w*|hospital\w*|tablets?|pills?|painkillers?|medicine\w*|meds)\b/i, 'mentions medicine or another health practitioner'],
  // Clinical description of the service
  [/\b(treatment\w*|therap(y|ies|eutic)|protocol\w*|oxygen levels?|dosage|course of)\b/i, 'describes the treatment itself'],
];

const CLINICAL_TO_FLAG: Record<string, TestimonialFlag> = {
  'injury or procedure': 'mentions a symptom, condition or body part',
  'condition name': 'mentions a symptom, condition or body part',
  condition: 'mentions a symptom, condition or body part',
  symptoms: 'mentions a symptom, condition or body part',
  diagnosis: 'mentions a symptom, condition or body part',
  'medical history': 'mentions a symptom, condition or body part',
  medication: 'mentions medicine or another health practitioner',
};

/** Reasons a testimonial can't be shown on the clinic's website as written. Empty = OK. */
export function testimonialFlags(text: string): TestimonialFlag[] {
  const out = new Set<TestimonialFlag>();
  for (const [re, flag] of RULES) if (re.test(text)) out.add(flag);
  for (const w of findClinicalWording(text)) {
    const f = CLINICAL_TO_FLAG[w];
    if (f) out.add(f);
  }
  return [...out];
}

/** Splits text into sentences, keeping their punctuation. */
export function sentences(text: string): string[] {
  return (text.replace(/\s+/g, ' ').trim().match(/[^.!?]+[.!?]*/g) ?? []).map((s) => s.trim()).filter(Boolean);
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();

/**
 * True when every sentence of the excerpt is one of the reviewer's own
 * sentences, word for word (a leading or trailing "…" is allowed). Stops a
 * clinic from rewording what someone said.
 */
export function isExcerptOf(excerpt: string, original: string): boolean {
  const own = new Set(sentences(original).map(norm));
  const parts = sentences(excerpt.replace(/…|\.\.\./g, ' ')).map(norm).filter(Boolean);
  return parts.length > 0 && parts.every((p) => own.has(p));
}

/** The reviewer's sentences that pass the check, in order, as a suggested excerpt. */
export function suggestExcerpt(original: string): string | null {
  const ok = sentences(original).filter((s) => testimonialFlags(s).length === 0 && /[a-z]{3}/i.test(s));
  return ok.length ? ok.join(' ') : null;
}

/** "Sam T." from first and last name. */
export function displayName(first: string, last: string | null | undefined): string {
  const f = first.trim();
  const l = (last ?? '').trim();
  return l ? `${f} ${l[0].toUpperCase()}.` : f;
}
