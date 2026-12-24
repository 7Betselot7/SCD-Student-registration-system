/**
 * Authentication Component — unit tests.
 * Covers: bcrypt hashing/verification, JWT sign/verify/expiration,
 * role authorization (requireRole/authenticate), input validation,
 * missing/invalid credentials, and the registrar seed's env refusal.
 *
 * The users repository is auto-mocked so no database is required.
 */
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { AppError } from '../src/core/errors';
import { config } from '../src/core/config';
import { readSeedCredentials, seedRegistrar } from '../scripts/seed-registrar';

jest.mock('../src/components/auth/repository');

import * as repository from '../src/components/auth/repository';
import {
  getProfile,
  getUserName,
  login,
  register,
  signToken,
  verifyToken,
} from '../src/components/auth/service';
import { authenticate, requireRole } from '../src/components/auth/middleware';
import { UserRow } from '../src/components/auth/types';

const sampleRow: UserRow = {
  id: 42,
  email: 'student@example.edu',
  password_hash: 'placeholder',
  full_name: 'Synthetic Student',
  role: 'student',
  created_at: new Date('2026-12-16T00:00:00Z'),
};

const mockedRepo = repository as jest.Mocked<typeof repository>;

function mockCreateResolved(row: UserRow): void {
  mockedRepo.create.mockResolvedValue(row);
}

describe('password hashing (bcrypt)', () => {
  test('hash is not plaintext and verifies correctly', async () => {
    const password = 'Synthetic-Passw0rd!';
    const hash = await bcrypt.hash(password, 10);

    expect(hash).not.toBe(password);
    expect(hash.startsWith('$2')).toBe(true); // bcrypt cost-prefixed format
    await expect(bcrypt.compare(password, hash)).resolves.toBe(true);
    await expect(bcrypt.compare('wrong-password', hash)).resolves.toBe(false);
  });

  test('register stores a bcrypt hash, never the plaintext password', async () => {
    const password = 'Synthetic-Passw0rd!';
    mockCreateResolved(sampleRow);

    await register({ name: 'Synthetic Student', email: 'student@example.edu', password });

    const storedHash = mockedRepo.create.mock.calls[0][0].passwordHash;
    expect(storedHash).not.toBe(password);
    await expect(bcrypt.compare(password, storedHash)).resolves.toBe(true);
  });

  test('register always creates role="student" regardless of input', async () => {
    mockCreateResolved(sampleRow);

    const result = await register({
      name: 'Synthetic Student',
      email: 'student@example.edu',
      password: 'Synthetic-Passw0rd!',
      role: 'registrar', // hostile input — must be ignored (not in signature, but present at runtime)
    } as Parameters<typeof register>[0]);

    expect(mockedRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'student' }),
    );
    expect(result.role).toBe('student');
  });
});

describe('JWT sign / verify', () => {
  test('signToken → verifyToken roundtrip returns userId and role', () => {
    const token = signToken(sampleRow);
    const auth = verifyToken(token);

    expect(auth).toEqual({ userId: 42, role: 'student' });
  });

  test('token carries an expiration claim', () => {
    const token = signToken(sampleRow);
    const payload = jwt.decode(token) as jwt.JwtPayload;

    expect(payload).not.toBeNull();
    expect(typeof payload!.exp).toBe('number');
    expect(payload!.exp! > Math.floor(Date.now() / 1000)).toBe(true);
  });

  test('expired token is rejected with 401', () => {
    const expired = jwt.sign({ role: 'student' }, config.jwtSecret, {
      subject: '42',
      expiresIn: -10, // issued 10 seconds in the past
    });

    expect(() => verifyToken(expired)).toThrow(AppError);
    expect(() => verifyToken(expired)).toThrow(/Invalid or expired token/);
  });

  test('token signed with a different secret is rejected', () => {
    const forged = jwt.sign({ role: 'registrar' }, 'not-our-secret', {
      subject: '1',
      expiresIn: 3600,
    });

    expect(() => verifyToken(forged)).toThrow(/Invalid or expired token/);
  });

  test('malformed token is rejected', () => {
    expect(() => verifyToken('not.a.jwt')).toThrow(/Invalid or expired token/);
    expect(() => verifyToken('')).toThrow(/Invalid or expired token/);
  });

  test('non-numeric subject is rejected even with a valid signature', () => {
    const weird = jwt.sign({ role: 'student' }, config.jwtSecret, {
      subject: 'abc',
      expiresIn: 3600,
    });

    expect(() => verifyToken(weird)).toThrow(/Invalid or expired token/);
  });

  test('zero subject is rejected (user ids must be positive)', () => {
    const zero = jwt.sign({ role: 'student' }, config.jwtSecret, {
      subject: '0',
      expiresIn: 3600,
    });

    expect(() => verifyToken(zero)).toThrow(/Invalid or expired token/);
  });

  test('subject beyond the safe integer range is rejected', () => {
    // 2^53 — Number('9007199254740992') is no longer a safe integer.
    const huge = jwt.sign({ role: 'student' }, config.jwtSecret, {
      subject: '9007199254740992',
      expiresIn: 3600,
    });

    expect(() => verifyToken(huge)).toThrow(/Invalid or expired token/);
  });

  test('verification is restricted to HS256 (alg=none rejected)', () => {
    // Hand-crafted unsigned token: correct-looking payload, no signature.
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ sub: '42', role: 'student' }),
    ).toString('base64url');
    const unsigned = `${header}.${payload}.`;

    expect(() => verifyToken(unsigned)).toThrow(/Invalid or expired token/);
  });
});

describe('role authorization (requireRole / authenticate)', () => {
  function fakeReq(user?: { userId: number; role: 'student' | 'registrar' }, authHeader?: string) {
    return {
      headers: authHeader ? { authorization: authHeader } : {},
      user,
    } as any;
  }
  const res = {} as any;

  test('requireRole allows the matching role', () => {
    const next = jest.fn();
    requireRole('registrar')(fakeReq({ userId: 1, role: 'registrar' }), res, next);

    expect(next).toHaveBeenCalledWith(); // no error
  });

  test('requireRole denies a student on a registrar-only route with 403', () => {
    const next = jest.fn();
    requireRole('registrar')(fakeReq({ userId: 1, role: 'student' }), res, next);

    expect(next).toHaveBeenCalledTimes(1);
    const err = next.mock.calls[0][0] as AppError;
    expect(err).toBeInstanceOf(AppError);
    expect(err.statusCode).toBe(403);
  });

  test('requireRole denies a registrar on a student-only route with 403', () => {
    const next = jest.fn();
    requireRole('student')(fakeReq({ userId: 1, role: 'registrar' }), res, next);

    expect((next.mock.calls[0][0] as AppError).statusCode).toBe(403);
  });

  test('requireRole without an authenticated user returns 401', () => {
    const next = jest.fn();
    requireRole('registrar')(fakeReq(undefined), res, next);

    expect((next.mock.calls[0][0] as AppError).statusCode).toBe(401);
  });

  test('authenticate attaches the user for a valid Bearer token', () => {
    const next = jest.fn();
    const req = fakeReq(undefined, `Bearer ${signToken(sampleRow)}`);

    authenticate(req, res, next);

    expect(next).toHaveBeenCalledWith();
    expect(req.user).toEqual({ userId: 42, role: 'student' });
  });

  test('authenticate rejects a missing header with 401', () => {
    const next = jest.fn();
    authenticate(fakeReq(undefined), res, next);

    expect((next.mock.calls[0][0] as AppError).statusCode).toBe(401);
    expect((next.mock.calls[0][0] as AppError).message).toMatch(/Authentication required/);
  });

  test('authenticate rejects a garbage token with 401', () => {
    const next = jest.fn();
    authenticate(fakeReq(undefined, 'Bearer garbage.token.value'), res, next);

    expect((next.mock.calls[0][0] as AppError).statusCode).toBe(401);
  });

  test.each(['Bearer', 'bearer', 'BEARER', 'BeArEr'])(
    'authenticate accepts the %s scheme (case-insensitive)',
    (scheme) => {
      const next = jest.fn();
      const req = fakeReq(undefined, `${scheme} ${signToken(sampleRow)}`);

      authenticate(req, res, next);

      expect(next).toHaveBeenCalledWith();
      expect(req.user).toEqual({ userId: 42, role: 'student' });
    },
  );

  test('authenticate rejects a non-Bearer scheme (Basic) with 401', () => {
    const next = jest.fn();
    authenticate(fakeReq(undefined, 'Basic dXNlcjpwYXNz'), res, next);

    expect((next.mock.calls[0][0] as AppError).statusCode).toBe(401);
    expect((next.mock.calls[0][0] as AppError).message).toMatch(/Authentication required/);
  });

  test('authenticate rejects a Bearer header with an empty token', () => {
    const next = jest.fn();
    authenticate(fakeReq(undefined, 'Bearer '), res, next);

    expect((next.mock.calls[0][0] as AppError).statusCode).toBe(401);
    expect((next.mock.calls[0][0] as AppError).message).toMatch(/Authentication required/);
  });
});

describe('input validation and invalid credentials', () => {
  beforeEach(() => {
    mockedRepo.findByEmail.mockReset();
    mockedRepo.create.mockReset();
  });

  test('register rejects a missing name with 400', async () => {
    await expect(
      register({ name: '  ', email: 'a@b.co', password: 'long-enough-pw' }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  test('register rejects an invalid email with 400', async () => {
    await expect(
      register({ name: 'Test User', email: 'not-an-email', password: 'long-enough-pw' }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  test('register rejects a short password with 400', async () => {
    await expect(
      register({ name: 'Test User', email: 'a@b.co', password: 'short' }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  test('login rejects an unknown email with 401', async () => {
    mockedRepo.findByEmail.mockResolvedValue(null);

    await expect(
      login({ email: 'nobody@example.edu', password: 'whatever-123' }),
    ).rejects.toMatchObject({ statusCode: 401, message: 'Invalid email or password' });
  });

  test('login rejects a wrong password with 401', async () => {
    const hash = await bcrypt.hash('Correct-Passw0rd!', 10);
    mockedRepo.findByEmail.mockResolvedValue({ ...sampleRow, password_hash: hash });

    await expect(
      login({ email: sampleRow.email, password: 'Wrong-Passw0rd!' }),
    ).rejects.toMatchObject({ statusCode: 401, message: 'Invalid email or password' });
  });

  test('login rejects a missing password with 400', async () => {
    await expect(login({ email: sampleRow.email, password: '' })).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  test('login rejects a password longer than 72 UTF-8 bytes with 400', async () => {
    // 73 ASCII characters = 73 bytes — bcrypt would truncate silently.
    await expect(
      login({ email: sampleRow.email, password: 'a'.repeat(73) }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/72 bytes/),
    });
  });

  test('login rejects a multi-byte password over 72 UTF-8 bytes with 400', async () => {
    const multibyte = 'é'.repeat(37); // 37 characters, 74 UTF-8 bytes
    expect(Buffer.byteLength(multibyte, 'utf8')).toBe(74);

    await expect(login({ email: sampleRow.email, password: multibyte })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/72 bytes/),
    });
  });

  test('getProfile rejects an unknown user id with 401', async () => {
    mockedRepo.findById.mockResolvedValue(null);

    await expect(getProfile(9999)).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe('getUserName port (receipt display name)', () => {
  test('returns only the full name for an existing user', async () => {
    mockedRepo.findById.mockResolvedValue(sampleRow);

    expect(await getUserName(42)).toBe('Synthetic Student');
    expect(mockedRepo.findById).toHaveBeenCalledWith(42);
  });

  test('unknown user id → null (no throw)', async () => {
    mockedRepo.findById.mockResolvedValue(null);

    expect(await getUserName(9999)).toBeNull();
  });
});

describe('registrar seed script', () => {
  test('refuses to run when both variables are missing', () => {
    expect(() => readSeedCredentials({})).toThrow(/SEED_REGISTRAR_EMAIL and SEED_REGISTRAR_PASSWORD/);
  });

  test('refuses to run when only the email is set', () => {
    expect(() =>
      readSeedCredentials({ SEED_REGISTRAR_EMAIL: 'reg@example.edu' }),
    ).toThrow(/SEED_REGISTRAR_PASSWORD/);
  });

  test('refuses to run when only the password is set', () => {
    expect(() => readSeedCredentials({ SEED_REGISTRAR_PASSWORD: 'secret-123' })).toThrow(
      /SEED_REGISTRAR_EMAIL/,
    );
  });

  test('refuses an invalid email format', () => {
    expect(() =>
      readSeedCredentials({ SEED_REGISTRAR_EMAIL: 'nope', SEED_REGISTRAR_PASSWORD: 'secret-123' }),
    ).toThrow(/not a valid email/);
  });

  test('seedRegistrar rejects missing env BEFORE touching the database', async () => {
    // readSeedCredentials throws on the first line of seedRegistrar — no SQL runs.
    await expect(seedRegistrar({})).rejects.toThrow(/SEED_REGISTRAR_EMAIL and SEED_REGISTRAR_PASSWORD/);
  });

  test('returns credentials when both variables are present', () => {
    const creds = readSeedCredentials({
      SEED_REGISTRAR_EMAIL: ' Reg@Example.EDU ',
      SEED_REGISTRAR_PASSWORD: 'secret-123',
    });

    expect(creds).toEqual({ email: 'reg@example.edu', password: 'secret-123' });
  });
});
