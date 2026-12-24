/**
 * Stage 1 onboarding fixtures — shared by the integration suites.
 *
 * The submission gate (src/submissionGate.ts) requires, before any
 * submit/resubmit through the real HTTP API:
 *   1. a complete student profile (seven personal fields + a profile
 *      image — the image is mandatory, see completeStudentProfile),
 *   2. one active National ID + one active education certificate,
 *   3. a program_name from the verified catalogue.
 *
 * Existing integration files were written before Stage 1; they call these
 * helpers right after creating their synthetic student/application so
 * their original journeys keep working unchanged. All values are
 * synthetic test data; rows are owned by the caller's cleanup (the
 * profile columns live on the caller's own user row, document rows
 * cascade with their application).
 */
import { randomUUID } from 'crypto';
import { query } from '../src/core/db';

/** Official AASTU catalogue — mirrors src/components/applications/programs.ts. */
export const CATALOGUE_PROGRAMS = [
  'Architecture',
  'Chemical Engineering',
  'Civil Engineering',
  'Electrical and Computer Engineering',
  'Electromechanical Engineering',
  'Environmental Engineering',
  'Mechanical Engineering',
  'Mining Engineering',
  'Software Engineering',
  'Biotechnology',
  'Food Science and Applied Nutrition',
  'Geology',
  'Industrial Chemistry',
] as const;

/** Fill every required profile field of the given user (synthetic data). */
export async function completeStudentProfile(userId: number): Promise<void> {
  await query(
    `UPDATE users
        SET first_name = 'ITest',
            last_name = 'Student',
            date_of_birth = '2000-01-01',
            gender = 'other',
            phone = '+251900000001',
            previous_school = 'ITest Senior Secondary',
            current_education_level = 'Grade 12',
            profile_image_stored_name = 'itest-profile-' || $1 || '.png',
            profile_updated_at = now()
      WHERE id = $1`,
    [userId],
  );
  // NOTE: the submission gate reads only the profile_image_stored_name
  // COLUMN; these suites never stream the image, so no file is written.
  // The column disappears with the caller's own user row in afterAll.
}

/**
 * Insert the two ACTIVE documents the gate requires for an application.
 * `stored_name` values are unique UUIDs (the files themselves are never
 * read by the gate; downloads are not exercised for these fixtures).
 */
export async function seedRequiredDocuments(
  applicationId: number,
  uploaderId: number,
): Promise<void> {
  await query(
    `INSERT INTO documents
       (application_id, original_name, stored_name, mime_type, size_bytes,
        uploaded_by, category, is_active)
     VALUES
       ($1, 'itest-national-id.jpg', $2, 'image/jpeg', 1024, $3, 'national_id', TRUE),
       ($1, 'itest-certificate.pdf', $4, 'application/pdf', 2048, $3, 'education_certificate', TRUE)`,
    [
      applicationId,
      `itest-id-${randomUUID()}.jpg`,
      uploaderId,
      `itest-cert-${randomUUID()}.pdf`,
    ],
  );
}

/** Convenience: profile + both documents for one application. */
export async function seedOnboarding(
  userId: number,
  applicationId: number,
): Promise<void> {
  await completeStudentProfile(userId);
  await seedRequiredDocuments(applicationId, userId);
}
