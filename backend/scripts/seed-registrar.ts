/**
 * Registrar seed script — creates the first registrar account.
 *
 * Credentials come ONLY from environment variables:
 *   SEED_REGISTRAR_EMAIL, SEED_REGISTRAR_PASSWORD
 * The script refuses to run when either is missing and never hardcodes a
 * password. Password policy: at least 8 characters, at most 72 UTF-8 bytes.
 *
 * Collision policy for an existing account with the same email:
 *   - role 'registrar' → report it already exists, change nothing.
 *   - any other role   → refuse with a clear error (never promote/modify).
 *
 * Usage: npm run seed:registrar   (from backend/)
 */
import bcrypt from 'bcrypt';
import { pool, query } from '../src/core/db';

const BCRYPT_ROUNDS = 10;

export interface SeedCredentials {
  email: string;
  password: string;
}

/**
 * Read and validate seed credentials from the environment.
 * Throws when either value is missing — the script exits before touching
 * the database in that case.
 */
export function readSeedCredentials(env: NodeJS.ProcessEnv): SeedCredentials {
  const email = env.SEED_REGISTRAR_EMAIL?.trim();
  const password = env.SEED_REGISTRAR_PASSWORD;
  if (!email || !password) {
    throw new Error(
      'Refusing to seed: SEED_REGISTRAR_EMAIL and SEED_REGISTRAR_PASSWORD must both be set in the environment.',
    );
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Refusing to seed: SEED_REGISTRAR_EMAIL is not a valid email address.');
  }
  // Same password policy as registration: bcrypt truncates at 72 bytes and
  // an 8-character minimum keeps the seeded account reasonably strong.
  if (password.length < 8) {
    throw new Error('Refusing to seed: SEED_REGISTRAR_PASSWORD must be at least 8 characters.');
  }
  if (Buffer.byteLength(password, 'utf8') > 72) {
    throw new Error('Refusing to seed: SEED_REGISTRAR_PASSWORD must be at most 72 UTF-8 bytes.');
  }
  return { email: email.toLowerCase(), password };
}

type ExistingRole = 'none' | 'registrar' | 'other';

/** Look up the role for an email without modifying anything. */
async function inspectExisting(email: string): Promise<ExistingRole> {
  const { rows } = await query<{ role: string }>(
    'SELECT role FROM users WHERE email = $1',
    [email],
  );
  if (rows.length === 0) return 'none';
  return rows[0].role === 'registrar' ? 'registrar' : 'other';
}

function refusalError(email: string): Error {
  return new Error(
    `Refusing to seed: an account with email ${email} already exists and is not a registrar. ` +
      'Existing accounts are never promoted or modified automatically.',
  );
}

export type SeedResult =
  | { created: true; email: string; status: 'created' }
  | { created: false; email: string; status: 'already_registrar' };

/**
 * Create the registrar account under the collision policy above.
 * Returns whether a new row was inserted; throws when a non-registrar
 * account already owns the email.
 */
export async function seedRegistrar(
  env: NodeJS.ProcessEnv = process.env,
): Promise<SeedResult> {
  const { email, password } = readSeedCredentials(env); // throws BEFORE any DB access

  const existing = await inspectExisting(email);
  if (existing === 'registrar') {
    return { created: false, email, status: 'already_registrar' };
  }
  if (existing === 'other') {
    throw refusalError(email);
  }

  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const { rowCount } = await query(
    `INSERT INTO users (email, password_hash, full_name, role)
     VALUES ($1, $2, $3, 'registrar')
     ON CONFLICT (email) DO NOTHING`,
    [email, passwordHash, 'Registrar'],
  );

  if ((rowCount ?? 0) === 0) {
    // Lost a race against a concurrent insert — apply the same policy.
    const raced = await inspectExisting(email);
    if (raced === 'registrar') {
      return { created: false, email, status: 'already_registrar' };
    }
    throw refusalError(email);
  }
  return { created: true, email, status: 'created' };
}

// Run only when executed directly (not when imported by tests).
if (require.main === module) {
  seedRegistrar()
    .then(({ status, email }) => {
      if (status === 'created') {
        console.log(`Registrar seeded: ${email}`);
      } else {
        console.log(`Registrar already exists (no change): ${email}`);
      }
      return pool.end();
    })
    .catch((err: Error) => {
      console.error(err.message);
      process.exit(1);
    });
}
