/**
 * Authentication Component — API/integration tests (Supertest).
 * Runs the real Express app (routes + service + middleware + error handling)
 * with an in-memory fake users repository — no PostgreSQL required.
 *
 * Covered: student registration, duplicate rejection, login success/failure,
 * authenticated /me, unauthorized requests, student denied registrar-only
 * access, registrar authentication.
 */
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';

// In-memory users store standing in for the PostgreSQL repository.
jest.mock('../src/components/auth/repository', () => {
  const { AppError } = require('../src/core/errors');
  const users = new Map<string, any>();
  let nextId = 1;
  return {
    __users: users,
    findByEmail: async (email: string) => users.get(email.trim().toLowerCase()) ?? null,
    findById: async (id: number) =>
      [...users.values()].find((u) => u.id === id) ?? null,
    create: async ({
      email,
      passwordHash,
      fullName,
      role,
    }: {
      email: string;
      passwordHash: string;
      fullName: string;
      role: string;
    }) => {
      const key = email.trim().toLowerCase();
      if (users.has(key)) {
        throw new AppError('Email already registered', 409); // mirrors UNIQUE(email)
      }
      const row = {
        id: nextId++,
        email: key,
        password_hash: passwordHash,
        full_name: fullName,
        role,
        created_at: new Date(),
      };
      users.set(key, row);
      return row;
    },
  };
});

import { createApp } from '../src/app';
import { errorHandler } from '../src/core/errors';
import { authenticate, requireRole } from '../src/components/auth';

const app = createApp();

/** Registrar-only probe mounted with the real middleware chain. */
const probeApp = express();
probeApp.get(
  '/api/probe/registrar',
  authenticate,
  requireRole('registrar'),
  (req, res) => {
    res.json({ ok: true, userId: req.user!.userId });
  },
);
probeApp.use(errorHandler);

const studentCreds = {
  name: 'Synthetic Student',
  email: 'Student@Example.EDU',
  password: 'Student-Passw0rd!',
};

async function registerStudent(overrides: Partial<typeof studentCreds> = {}) {
  return request(app).post('/api/auth/register').send({ ...studentCreds, ...overrides });
}

async function loginAs(email: string, password: string) {
  return request(app).post('/api/auth/login').send({ email, password });
}

function asUser(body: { user?: Record<string, unknown> }) {
  return JSON.stringify(body);
}

describe('POST /api/auth/register', () => {
  test('creates a student and returns a safe profile (201)', async () => {
    const res = await registerStudent();

    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({
      name: studentCreds.name,
      email: 'student@example.edu', // normalized to lowercase
      role: 'student',
    });
    expect(res.body.user).toHaveProperty('id');
    // Never expose password material.
    expect(asUser(res.body)).not.toContain('password');
    expect(asUser(res.body)).not.toContain('password_hash');
  });

  test('ignores a client-supplied role=registrar (always student)', async () => {
    const res = await request(app).post('/api/auth/register').send({
      ...studentCreds,
      email: 'sneaky@example.edu',
      role: 'registrar',
    });

    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('student');
  });

  test('rejects a duplicate email with 409 (case-insensitive)', async () => {
    await registerStudent(); // registers Student@Example.EDU
    const res = await registerStudent({ email: 'student@example.edu' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already registered/i);
  });

  test('rejects an invalid email with 400', async () => {
    const res = await registerStudent({ email: 'not-an-email' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/email/i);
  });

  test('rejects a short password with 400', async () => {
    const res = await registerStudent({ password: 'short' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/at least 8/);
  });
});

describe('POST /api/auth/login', () => {
  test('returns a JWT and safe profile on success (200)', async () => {
    await registerStudent();
    const res = await loginAs(studentCreds.email, studentCreds.password);

    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.user).toMatchObject({ email: 'student@example.edu', role: 'student' });
    expect(asUser(res.body)).not.toContain('password');

    // The issued token must verify with the configured secret.
    const payload = jwt.verify(res.body.token, process.env.JWT_SECRET!) as jwt.JwtPayload;
    expect(Number(payload.sub)).toBe(res.body.user.id);
    expect(payload.role).toBe('student');
  });

  test('rejects a wrong password with 401', async () => {
    await registerStudent();
    const res = await loginAs(studentCreds.email, 'Wrong-Passw0rd!');

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Invalid email or password');
  });

  test('rejects an unknown email with the same 401 message (no enumeration)', async () => {
    const res = await loginAs('ghost@example.edu', 'Whatever-Passw0rd!');

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Invalid email or password');
  });

  test('rejects a missing password with 400', async () => {
    const res = await loginAs(studentCreds.email, '');

    expect(res.status).toBe(400);
  });

  test('rejects a password longer than 72 UTF-8 bytes with 400', async () => {
    const res = await loginAs(studentCreds.email, 'a'.repeat(73));

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/72 bytes/);
  });
});

describe('GET /api/auth/me', () => {
  test('returns the profile for a valid token (200)', async () => {
    await registerStudent();
    const { body } = await loginAs(studentCreds.email, studentCreds.password);

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${body.token}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ email: 'student@example.edu', role: 'student' });
    expect(asUser(res.body)).not.toContain('password');
  });

  test('rejects a request without a token (401)', async () => {
    const res = await request(app).get('/api/auth/me');

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/Authentication required/);
  });

  test('rejects a garbage token (401)', async () => {
    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', 'Bearer not.a.real.token');

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/Invalid or expired token/);
  });
});

describe('role authorization at the API level', () => {
  test('student is denied a registrar-only route (403)', async () => {
    await registerStudent();
    const { body } = await loginAs(studentCreds.email, studentCreds.password);

    const res = await request(probeApp)
      .get('/api/probe/registrar')
      .set('Authorization', `Bearer ${body.token}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Forbidden/);
  });

  test('registrar account can authenticate and passes the registrar gate', async () => {
    // Simulate what the seed script does: store a bcrypt-hashed registrar.
    const repo = jest.requireMock('../src/components/auth/repository');
    const registrarPassword = 'Registrar-Passw0rd!';
    await repo.create({
      email: 'registrar@example.edu',
      passwordHash: await bcrypt.hash(registrarPassword, 10),
      fullName: 'Registrar',
      role: 'registrar',
    });

    const login = await loginAs('registrar@example.edu', registrarPassword);
    expect(login.status).toBe(200);
    expect(login.body.user.role).toBe('registrar');

    const res = await request(probeApp)
      .get('/api/probe/registrar')
      .set('Authorization', `Bearer ${login.body.token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, userId: login.body.user.id });
  });

  test('registrar-only route rejects unauthenticated access (401)', async () => {
    const res = await request(probeApp).get('/api/probe/registrar');

    expect(res.status).toBe(401);
  });
});
