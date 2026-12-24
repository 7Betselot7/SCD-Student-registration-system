/**
 * Authentication Component — service layer.
 * Passwords are hashed with bcrypt before storage; JWTs are signed with
 * JWT_SECRET from the environment (config.jwtSecret).
 */
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { config } from '../../core/config';
import { AppError } from '../../core/errors';
import * as repository from './repository';
import type { UpdateProfileInput } from './repository';
import {
  AuthUser,
  ProfileReadiness,
  ProfileRow,
  Role,
  SafeProfile,
  SafeUser,
  UserRow,
} from './types';

const BCRYPT_ROUNDS = 10;
const TOKEN_TTL_SECONDS = 8 * 60 * 60; // 8 hours

/** Strip everything that must never leave the server. */
export function toSafeUser(row: UserRow): SafeUser {
  return {
    id: row.id,
    name: row.full_name,
    email: row.email,
    role: row.role,
  };
}

function validateName(name: unknown): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new AppError('Name is required', 400);
  }
  if (name.trim().length > 255) {
    throw new AppError('Name must be at most 255 characters', 400);
  }
  return name.trim();
}

function validateEmail(email: unknown): string {
  if (typeof email !== 'string' || email.trim().length === 0) {
    throw new AppError('Email is required', 400);
  }
  const trimmed = email.trim();
  // Deliberately simple format check — deliverability is out of scope.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) || trimmed.length > 255) {
    throw new AppError('Invalid email address', 400);
  }
  return trimmed.toLowerCase();
}

function validatePassword(password: unknown): string {
  if (typeof password !== 'string' || password.length === 0) {
    throw new AppError('Password is required', 400);
  }
  if (password.length < 8) {
    throw new AppError('Password must be at least 8 characters', 400);
  }
  assertPasswordMaxBytes(password);
  return password;
}

/**
 * bcrypt silently truncates input beyond 72 UTF-8 bytes, which would let a
 * caller authenticate against a truncated hash — reject instead. Shared by
 * registration and login so both enforce the same limit.
 */
function assertPasswordMaxBytes(password: string): void {
  if (Buffer.byteLength(password, 'utf8') > 72) {
    throw new AppError('Password must be at most 72 bytes', 400);
  }
}

/**
 * Public registration — ALWAYS creates a student.
 * Any `role` field in the request body is ignored by design.
 */
export async function register(input: {
  name: unknown;
  email: unknown;
  password: unknown;
}): Promise<SafeUser> {
  const fullName = validateName(input.name);
  const email = validateEmail(input.email);
  const password = validatePassword(input.password);

  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const row = await repository.create({
    email,
    passwordHash,
    fullName,
    role: 'student', // never taken from client input
  });
  return toSafeUser(row);
}

/** Validate credentials and issue a JWT. */
export async function login(input: {
  email: unknown;
  password: unknown;
}): Promise<{ token: string; user: SafeUser }> {
  const email = validateEmail(input.email);
  if (typeof input.password !== 'string' || input.password.length === 0) {
    throw new AppError('Password is required', 400);
  }
  // Same 72-byte ceiling as registration — never let bcrypt truncate.
  assertPasswordMaxBytes(input.password);

  const row = await repository.findByEmail(email);
  // Single generic message for "unknown email" and "wrong password"
  // so callers cannot enumerate registered addresses.
  const valid =
    row !== null && (await bcrypt.compare(input.password, row.password_hash));
  if (!row || !valid) {
    throw new AppError('Invalid email or password', 401);
  }

  return { token: signToken(row), user: toSafeUser(row) };
}

/** Safe profile for GET /api/auth/me. */
export async function getProfile(userId: number): Promise<SafeUser> {
  const row = await repository.findById(userId);
  if (!row) {
    throw new AppError('Invalid or expired token', 401);
  }
  return toSafeUser(row);
}

/** Sign a JWT carrying the user id (subject) and role. */
export function signToken(row: UserRow): string {
  return jwt.sign({ role: row.role }, config.jwtSecret, {
    subject: String(row.id),
    expiresIn: TOKEN_TTL_SECONDS,
  });
}

/**
 * Internal port: display name for ANY user id — used by the Payment
 * Adapter to render a receipt (student name) without exposing email or
 * other profile data. Returns null when the user does not exist. The
 * full row (incl. password_hash) never leaves this function.
 */
export async function getUserName(userId: number): Promise<string | null> {
  const row = await repository.findById(userId);
  return row ? row.full_name : null;
}

// ---------------------------------------------------------------------------
// Student profile (Stage 1 — onboarding)
// ---------------------------------------------------------------------------

/** Profile image rules: JPEG/PNG only, ≤ 2 MB (kept separate from documents). */
export const PROFILE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

const PROFILE_IMAGE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

/**
 * Magic bytes for JPEG/PNG. Deliberately duplicated from Document
 * Management: documents already requires Authentication, so auth must not
 * import documents (that would create a component cycle).
 */
const PROFILE_MAGIC: ReadonlyArray<readonly [Buffer, string]> = [
  [Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg'], // JPEG SOI
  [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'],
];

/** Required profile fields, in the order readiness reports them. */
const REQUIRED_PROFILE_FIELDS = [
  'first_name',
  'last_name',
  'date_of_birth',
  'gender',
  'phone',
  'previous_school',
  'current_education_level',
] as const;

/**
 * Readiness key for the mandatory profile image (original requirement:
 * a student profile image is REQUIRED, not optional). The image lives in
 * `users.profile_image_stored_name` — not among the personal fields — so
 * readiness appends this key after the field keys. The image stays
 * completely separate from application documents (different table,
 * different endpoint, different storage directory).
 */
const PROFILE_IMAGE_KEY = 'profile_image';

function isFilled(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Readiness keys still missing (empty array = profile complete). */
export function missingProfileFields(row: ProfileRow): string[] {
  const missing: string[] = REQUIRED_PROFILE_FIELDS.filter((field) => !isFilled(row[field]));
  if (row.profile_image_stored_name === null) missing.push(PROFILE_IMAGE_KEY);
  return missing;
}

/** Strip internal fields (stored image name) from a profile row. */
function toSafeProfile(row: ProfileRow): SafeProfile {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    first_name: row.first_name,
    last_name: row.last_name,
    date_of_birth: row.date_of_birth,
    gender: row.gender,
    phone: row.phone,
    previous_school: row.previous_school,
    current_education_level: row.current_education_level,
    has_profile_image: row.profile_image_stored_name !== null,
    profile_updated_at: row.profile_updated_at,
  };
}

function profileEnvelope(row: ProfileRow): {
  profile: SafeProfile;
  readiness: ProfileReadiness;
} {
  const missing = missingProfileFields(row);
  return {
    profile: toSafeProfile(row),
    readiness: { complete: missing.length === 0, missing },
  };
}

/**
 * Internal port `getProfileReadiness(userId) → missing keys` consumed by
 * the submission gate (src/submissionGate.ts). An unknown user reports
 * everything missing rather than leaking account existence.
 */
export async function getProfileReadiness(userId: number): Promise<string[]> {
  const row = await repository.findProfileById(userId);
  if (!row) return [...REQUIRED_PROFILE_FIELDS, PROFILE_IMAGE_KEY];
  return missingProfileFields(row);
}

/** GET /api/profile — profile fields plus the readiness report. */
export async function getStudentProfile(
  userId: number,
): Promise<{ profile: SafeProfile; readiness: ProfileReadiness }> {
  const row = await repository.findProfileById(userId);
  if (!row) {
    throw new AppError('Invalid or expired token', 401);
  }
  return profileEnvelope(row);
}

function validateOptionalText(
  value: unknown,
  field: string,
  maxLength: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AppError(`${field} must be a non-empty string`, 400);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new AppError(`${field} must be at most ${maxLength} characters`, 400);
  }
  return trimmed;
}

function validateDateOfBirth(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new AppError('date_of_birth must use the YYYY-MM-DD format', 400);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  // Round-trip guard rejects impossible calendar dates (2026-02-31).
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new AppError('date_of_birth is not a valid date', 400);
  }
  if (value < '1900-01-01') {
    throw new AppError('date_of_birth must be 1900-01-01 or later', 400);
  }
  if (value > new Date().toISOString().slice(0, 10)) {
    throw new AppError('date_of_birth cannot be in the future', 400);
  }
  return value;
}

function validatePhone(value: unknown): string | undefined {
  const trimmed = validateOptionalText(value, 'phone', 30);
  if (trimmed === undefined) return undefined;
  if (!/^[+0-9()\-. ]{7,30}$/.test(trimmed)) {
    throw new AppError('phone may contain digits, spaces and + - ( ) . only', 400);
  }
  return trimmed;
}

/** PATCH /api/profile — partial update; unknown body keys are ignored. */
export async function updateStudentProfile(
  userId: number,
  input: Record<string, unknown>,
): Promise<{ profile: SafeProfile; readiness: ProfileReadiness }> {
  const fields: UpdateProfileInput = {};
  const first = validateOptionalText(input.first_name, 'first_name', 100);
  if (first !== undefined) fields.first_name = first;
  const last = validateOptionalText(input.last_name, 'last_name', 100);
  if (last !== undefined) fields.last_name = last;
  const dob = validateDateOfBirth(input.date_of_birth);
  if (dob !== undefined) fields.date_of_birth = dob;
  const gender = validateOptionalText(input.gender, 'gender', 50);
  if (gender !== undefined) fields.gender = gender;
  const phone = validatePhone(input.phone);
  if (phone !== undefined) fields.phone = phone;
  const school = validateOptionalText(input.previous_school, 'previous_school', 255);
  if (school !== undefined) fields.previous_school = school;
  const level = validateOptionalText(
    input.current_education_level,
    'current_education_level',
    100,
  );
  if (level !== undefined) fields.current_education_level = level;

  if (Object.keys(fields).length === 0) {
    throw new AppError('No updatable profile fields provided', 400);
  }
  const row = await repository.updateProfile(userId, fields);
  if (!row) {
    throw new AppError('Invalid or expired token', 401);
  }
  return profileEnvelope(row);
}

/** Resolve a stored image name to an absolute path (basename guard). */
function profileImagePath(storedName: string): string {
  if (
    storedName.length === 0 ||
    storedName.includes('..') ||
    path.basename(storedName) !== storedName
  ) {
    throw new AppError('Profile image not found', 404);
  }
  return path.join(config.uploadDir, 'profile-images', storedName);
}

/** Read the first bytes of a stored image and identify its real type. */
async function sniffProfileImage(filePath: string): Promise<string | null> {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(8);
    const { bytesRead } = await handle.read(buffer, 0, 8, 0);
    const head = buffer.subarray(0, bytesRead);
    for (const [magic, mimeType] of PROFILE_MAGIC) {
      if (head.subarray(0, magic.length).equals(magic)) return mimeType;
    }
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * POST /api/profile/image — store (or replace) the caller's profile image.
 * The file was written to disk by Multer; any rejection afterwards removes
 * it again so no orphan is left behind. The replaced image is deleted
 * best-effort after the database points at the new one.
 */
export async function setProfileImage(
  userId: number,
  file: Express.Multer.File,
): Promise<{ profile: SafeProfile; readiness: ProfileReadiness }> {
  try {
    if (!file) {
      throw new AppError('A file is required (multipart field "file")', 400);
    }
    if (file.size === 0) {
      throw new AppError('The uploaded file is empty', 400);
    }
    if (file.size > PROFILE_IMAGE_MAX_BYTES) {
      throw new AppError('File exceeds the 2 MB limit', 413);
    }
    const ext = path.extname(file.originalname).toLowerCase();
    const expected = PROFILE_IMAGE_TYPES[ext];
    if (!expected) {
      throw new AppError('Unsupported profile image type. Allowed: JPEG, PNG', 400);
    }
    const detected = await sniffProfileImage(file.path);
    if (detected !== expected) {
      throw new AppError('File contents do not match the declared file type', 400);
    }

    const current = await repository.findProfileById(userId);
    if (!current) {
      throw new AppError('Invalid or expired token', 401);
    }
    const row = await repository.setProfileImage(userId, path.basename(file.path));
    if (!row) {
      throw new AppError('Invalid or expired token', 401);
    }
    if (current.profile_image_stored_name) {
      await fs.promises
        .unlink(profileImagePath(current.profile_image_stored_name))
        .catch(() => undefined);
    }
    return profileEnvelope(row);
  } catch (err) {
    // Any failure removes the just-stored file (success keeps it).
    if (file?.path) await fs.promises.unlink(file.path).catch(() => undefined);
    throw err;
  }
}

/** GET /api/profile/image — on-disk path + MIME for the route to stream. */
export async function getProfileImage(
  userId: number,
): Promise<{ storagePath: string; mimeType: string }> {
  const row = await repository.findProfileById(userId);
  if (!row) {
    throw new AppError('Invalid or expired token', 401);
  }
  if (!row.profile_image_stored_name) {
    throw new AppError('No profile image on file', 404);
  }
  const storagePath = profileImagePath(row.profile_image_stored_name);
  try {
    await fs.promises.access(storagePath, fs.constants.R_OK);
  } catch {
    throw new AppError('Profile image not found', 404);
  }
  const ext = path.extname(storagePath).toLowerCase();
  return { storagePath, mimeType: PROFILE_IMAGE_TYPES[ext] ?? 'application/octet-stream' };
}

/**
 * Internal port `verifyToken(token) → { userId, role }` (ARCHITECTURE §2.1).
 * Throws AppError(401) for missing/invalid/expired tokens.
 */
export function verifyToken(token: string): AuthUser {
  let payload: jwt.JwtPayload;
  try {
    // Explicitly restrict the accepted algorithm (HS256 only) — rejects
    // alg=none and any asymmetric confusion attacks.
    payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
  } catch {
    throw new AppError('Invalid or expired token', 401);
  }
  // Subject must be a canonical numeric string of a positive, safe integer.
  const sub = payload.sub;
  if (typeof sub !== 'string' || !/^\d+$/.test(sub)) {
    throw new AppError('Invalid or expired token', 401);
  }
  const userId = Number(sub);
  const role = payload.role;
  if (
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    (role !== 'student' && role !== 'registrar')
  ) {
    throw new AppError('Invalid or expired token', 401);
  }
  return { userId, role: role as Role };
}
