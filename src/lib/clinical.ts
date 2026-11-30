/**
 * The CRM stores contact and booking data only. Notes must be non-clinical;
 * this catches likely clinical wording so the UI can warn before saving.
 * It errs toward warning. It is a guard rail, not a classifier.
 */
const PATTERNS: [RegExp, string][] = [
  [/\bdiagnos\w*/i, 'diagnosis'],
  [/\bsymptom\w*/i, 'symptoms'],
  [/\bmedicat\w*|\bprescri\w*|\bdosage\b|\d\s?mg\b/i, 'medication'],
  [/\bcondition\b/i, 'condition'],
  [/\bcancer\b|\btumou?r\b|\bchemo\w*|\bradiotherap\w*/i, 'condition name'],
  [/\bdiabet\w*|\bstroke\b|\bconcussion\b|\bseizure\w*|\bepilep\w*|\bfibromyalgia\b|\barthritis\b/i, 'condition name'],
  [/\bdepress\w*|\banxiety\b|\bptsd\b|\badhd\b|\bautis\w*/i, 'condition name'],
  [/\bwound\w*|\bulcer\w*|\bfracture\w*|\binjur\w*|\bsurgery\b|\bpost[- ]?op\b/i, 'injury or procedure'],
  [/\bpregnan\w*|\bhistory of\b|\bmedical history\b/i, 'medical history'],
  [/\bmedicare\b|\bhealth ?fund\b|\bdva\b/i, 'health fund or Medicare'],
];

export function findClinicalWording(text: string | null | undefined): string[] {
  if (!text) return [];
  const hits = new Set<string>();
  for (const [re, label] of PATTERNS) if (re.test(text)) hits.add(label);
  return [...hits];
}
