-- ===========================================================================
-- Stage 1 — Student onboarding support (ADDITIVE ONLY).
--
-- 1. Student profile columns on `users` (owned by the Authentication
--    Component). All columns are nullable: existing accounts keep working
--    and complete their profile through PATCH /api/profile. Nothing is
--    back-filled — splitting full_name automatically would invent data.
--    Profile readiness (used by the submission gate) requires the seven
--    personal fields; the profile image is optional.
--
-- 2. Document categories + soft-replace bookkeeping (Document Management):
--    - category: 'national_id' | 'education_certificate' | NULL
--      (NULL = legacy rows uploaded before Stage 1; shown as "Other" in
--      the UI and never satisfying submission readiness on their own)
--    - is_active: a replaced National ID row is deactivated, not deleted,
--      so history and downloads keep working
--    - replaced_at: when the row was superseded by a newer National ID
--
-- 3. Partial unique index: at most ONE active National ID per application,
--    enforced by the database (upload deactivates the previous row first).
--    Inactive/other-category rows are outside the index, so replaces and
--    multiple education certificates never conflict.
-- ===========================================================================

ALTER TABLE users
  ADD COLUMN first_name VARCHAR(100),
  ADD COLUMN last_name VARCHAR(100),
  ADD COLUMN date_of_birth DATE,
  ADD COLUMN gender VARCHAR(50),
  ADD COLUMN phone VARCHAR(30),
  ADD COLUMN previous_school VARCHAR(255),
  ADD COLUMN current_education_level VARCHAR(100),
  ADD COLUMN profile_image_stored_name VARCHAR(255),
  ADD COLUMN profile_updated_at TIMESTAMPTZ;

ALTER TABLE documents
  ADD COLUMN category VARCHAR(30),
  ADD COLUMN is_active BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN replaced_at TIMESTAMPTZ;

ALTER TABLE documents
  ADD CONSTRAINT documents_category_check
  CHECK (category IS NULL OR category IN ('national_id', 'education_certificate'));

CREATE UNIQUE INDEX uq_documents_active_national_id
  ON documents (application_id)
  WHERE category = 'national_id' AND is_active;
