/**
 * Application Management component — verified program catalogue (Stage 1).
 *
 * Source of truth for the searchable program dropdown. The list is a
 * deliberately small, maintainable constant: the officially listed AASTU
 * undergraduate programmes, grouped as published (Engineering, then
 * Natural and Applied Sciences) and alphabetical within each group.
 *
 * Sources:
 *   - https://www.aastu.edu.et/registrar/
 *   - https://www.aastu.edu.et/college-of-engineering/
 * The College of Engineering confirms its undergraduate programmes lead
 * to B.Sc. degrees, and the AASTU October 2026 newsletter confirms the
 * four Natural and Applied Sciences programmes as B.Sc. programmes.
 * No invented names and no MSc entries — MSc support is a later stage.
 *
 * The catalogue is enforced by the submission gate at submit/resubmit
 * time (src/submissionGate.ts): drafts may temporarily hold any program
 * name, but only a catalogue selection can reach `submitted`. Existing
 * application rows keep whatever historical program_name they hold.
 */

/** Official AASTU undergraduate programmes offered in Stage 1 (13 entries). */
export const PROGRAM_CATALOGUE: readonly string[] = [
  // Engineering
  'Architecture',
  'Chemical Engineering',
  'Civil Engineering',
  'Electrical and Computer Engineering',
  'Electromechanical Engineering',
  'Environmental Engineering',
  'Mechanical Engineering',
  'Mining Engineering',
  'Software Engineering',
  // Natural and Applied Sciences
  'Biotechnology',
  'Food Science and Applied Nutrition',
  'Geology',
  'Industrial Chemistry',
];

/** True when `value` is an exact (trimmed) catalogue entry. */
export function isCanonicalProgram(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    PROGRAM_CATALOGUE.includes(value.trim())
  );
}
