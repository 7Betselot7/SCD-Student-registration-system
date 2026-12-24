/** Authentication component shared types. */

/** The two application roles (ARCHITECTURE §9). */
export type Role = 'student' | 'registrar';

/** Authenticated principal attached to the request by `authenticate`. */
export interface AuthUser {
  userId: number;
  role: Role;
}

/** Safe user profile — never contains the password hash. */
export interface SafeUser {
  id: number;
  name: string;
  email: string;
  role: Role;
}

/** Raw row shape of the `users` table (owned by this component). */
export interface UserRow {
  id: number;
  email: string;
  password_hash: string;
  full_name: string;
  role: Role;
  created_at: Date | string;
}

/**
 * Student profile columns of `users` (Stage 1). All personal fields are
 * nullable — a profile becomes "complete" only when every required field
 * is set AND a profile image is on file (see missingProfileFields).
 * `date_of_birth` is projected as a plain 'YYYY-MM-DD' string (to_char in
 * the repository).
 */
export interface ProfileRow {
  id: number;
  email: string;
  role: Role;
  first_name: string | null;
  last_name: string | null;
  date_of_birth: string | null;
  gender: string | null;
  phone: string | null;
  previous_school: string | null;
  current_education_level: string | null;
  profile_image_stored_name: string | null;
  profile_updated_at: Date | string | null;
}

/** Public profile view — never exposes the stored image filename. */
export interface SafeProfile {
  id: number;
  email: string;
  role: Role;
  first_name: string | null;
  last_name: string | null;
  date_of_birth: string | null;
  gender: string | null;
  phone: string | null;
  previous_school: string | null;
  current_education_level: string | null;
  has_profile_image: boolean;
  profile_updated_at: Date | string | null;
}

/** Readiness report consumed by the UI and the submission gate. */
export interface ProfileReadiness {
  complete: boolean;
  /**
   * Readiness keys still missing, in fixed order: the personal profile
   * fields first, then `profile_image` when no image has been uploaded.
   */
  missing: string[];
}
