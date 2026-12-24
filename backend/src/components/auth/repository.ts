/**
 * Authentication Component — persistence layer.
 * Owns the `users` table; no other component touches it directly.
 */
import { query } from '../../core/db';
import { AppError } from '../../core/errors';
import { ProfileRow, Role, UserRow } from './types';

export interface CreateUserInput {
  email: string;
  passwordHash: string;
  fullName: string;
  role: Role;
}

/** SELECT list for profile reads — date_of_birth projected as YYYY-MM-DD. */
const PROFILE_COLUMNS = `
  id, email, role,
  first_name, last_name,
  to_char(date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
  gender, phone, previous_school, current_education_level,
  profile_image_stored_name, profile_updated_at`;

/** Find a user by email (case-insensitive: emails stored lowercased). */
export async function findByEmail(email: string): Promise<UserRow | null> {
  const { rows } = await query<UserRow>(
    'SELECT id, email, password_hash, full_name, role, created_at FROM users WHERE email = $1',
    [email.trim().toLowerCase()],
  );
  return rows[0] ?? null;
}

/** Find a user by primary key. */
export async function findById(id: number): Promise<UserRow | null> {
  const { rows } = await query<UserRow>(
    'SELECT id, email, password_hash, full_name, role, created_at FROM users WHERE id = $1',
    [id],
  );
  return rows[0] ?? null;
}

/**
 * All user ids holding the given role (Notification's registrar fan-out
 * port). Read-only; stays inside this component so no other component ever
 * queries the `users` table directly (ARCHITECTURE §6 ownership rule).
 */
export async function findIdsByRole(role: Role): Promise<number[]> {
  const { rows } = await query<{ id: number }>(
    'SELECT id FROM users WHERE role = $1 ORDER BY id',
    [role],
  );
  return rows.map((row) => row.id);
}

/** Insert a new user; maps the UNIQUE(email) violation to 409. */
export async function create(input: CreateUserInput): Promise<UserRow> {
  try {
    const { rows } = await query<UserRow>(
      `INSERT INTO users (email, password_hash, full_name, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, email, password_hash, full_name, role, created_at`,
      [
        input.email.trim().toLowerCase(),
        input.passwordHash,
        input.fullName.trim(),
        input.role,
      ],
    );
    return rows[0];
  } catch (err) {
    // PostgreSQL unique_violation on users.email
    if (typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505') {
      throw new AppError('Email already registered', 409);
    }
    throw err;
  }
}

/** Profile columns of one user (Stage 1), or null when the user is gone. */
export async function findProfileById(id: number): Promise<ProfileRow | null> {
  const { rows } = await query<ProfileRow>(
    `SELECT ${PROFILE_COLUMNS} FROM users WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/** Profile fields accepted by PATCH /api/profile (only these are written). */
export interface UpdateProfileInput {
  first_name?: string;
  last_name?: string;
  date_of_birth?: string;
  gender?: string;
  phone?: string;
  previous_school?: string;
  current_education_level?: string;
}

/**
 * Update the provided profile fields (partial update — absent keys are
 * never touched) and bump profile_updated_at. Returns the fresh row.
 */
export async function updateProfile(
  id: number,
  fields: UpdateProfileInput,
): Promise<ProfileRow | null> {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return findProfileById(id);

  const sets: string[] = [];
  const params: unknown[] = [id];
  for (const [column, value] of entries) {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  }
  sets.push('profile_updated_at = now()');

  const { rows } = await query<ProfileRow>(
    `UPDATE users SET ${sets.join(', ')} WHERE id = $1 RETURNING ${PROFILE_COLUMNS}`,
    params,
  );
  return rows[0] ?? null;
}

/**
 * Store the profile-image filename (basename only) or clear it with null.
 * Best-effort file deletion of the previous image happens in the service.
 */
export async function setProfileImage(
  id: number,
  storedName: string | null,
): Promise<ProfileRow | null> {
  const { rows } = await query<ProfileRow>(
    `UPDATE users
        SET profile_image_stored_name = $2,
            profile_updated_at = now()
      WHERE id = $1
      RETURNING ${PROFILE_COLUMNS}`,
    [id, storedName],
  );
  return rows[0] ?? null;
}
