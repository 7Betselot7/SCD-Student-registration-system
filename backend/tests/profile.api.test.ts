/**
 * Authentication Component — student profile API tests (Stage 1).
 *
 * Runs the real Express app with an in-memory users repository (profile
 * columns included) and REAL files on disk in the temp upload directory —
 * no PostgreSQL required.
 *
 * Covered: GET/PATCH /api/profile (validation, partial updates, readiness
 * report), profile image upload/replace/download (JPEG/PNG, magic bytes,
 * 2 MB limit), auth gates and mass-assignment protection.
 */
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// In-memory users store standing in for the PostgreSQL repository.
jest.mock('../src/components/auth/repository', () => {
  const { AppError } = require('../src/core/errors');
  const users = new Map<string, any>();
  let nextId = 1;

  function blankProfile(row: any) {
    return {
      first_name: null,
      last_name: null,
      date_of_birth: null,
      gender: null,
      phone: null,
      previous_school: null,
      current_education_level: null,
      profile_image_stored_name: null,
      profile_updated_at: null,
      ...row,
    };
  }

  return {
    __users: users,
    __reset(): void {
      users.clear();
      nextId = 1;
    },
    findByEmail: async (email: string) => users.get(email.trim().toLowerCase()) ?? null,
    findById: async (id: number) =>
      [...users.values()].find((u) => u.id === id) ?? null,
    findProfileById: async (id: number) => {
      const found = [...users.values()].find((u) => u.id === id);
      return found ? { ...found } : null;
    },
    updateProfile: async (id: number, fields: Record<string, string>) => {
      const found = [...users.values()].find((u) => u.id === id);
      if (!found) return null;
      Object.assign(found, fields);
      found.profile_updated_at = new Date();
      return { ...found };
    },
    setProfileImage: async (id: number, storedName: string | null) => {
      const found = [...users.values()].find((u) => u.id === id);
      if (!found) return null;
      found.profile_image_stored_name = storedName;
      found.profile_updated_at = new Date();
      return { ...found };
    },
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
        throw new AppError('Email already registered', 409);
      }
      const row = blankProfile({
        id: nextId++,
        email: key,
        password_hash: passwordHash,
        full_name: fullName,
        role,
        created_at: new Date(),
      });
      users.set(key, row);
      return { ...row };
    },
  };
});

import { createApp } from '../src/app';
import { config } from '../src/core/config';

const app = createApp();
const repo = jest.requireMock('../src/components/auth/repository');

function tokenFor(userId: number, role: 'student' | 'registrar' = 'student'): string {
  return jwt.sign({ role }, process.env.JWT_SECRET!, {
    subject: String(userId),
    expiresIn: 3600,
  });
}
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

/** Seed a student directly into the in-memory store; returns its id. */
async function seedStudent(): Promise<number> {
  const res = await request(app).post('/api/auth/register').send({
    name: 'Profile Student',
    email: `profile-${Date.now()}-${Math.random()}@test.local`,
    password: 'Profile-Passw0rd!',
  });
  return res.body.user.id as number;
}

/** Files this suite wrote under profile-images — removed in afterEach. */
let uploadedImages: string[] = [];

afterEach(async () => {
  for (const name of uploadedImages) {
    await fs.promises.unlink(path.join(config.uploadDir, 'profile-images', name)).catch(() => undefined);
  }
  uploadedImages = [];
  repo.__reset();
});

beforeEach(() => {
  repo.__reset();
});

async function uploadImage(
  token: string,
  content: Buffer,
  filename: string,
  contentType: string,
) {
  const res = await request(app)
    .post('/api/profile/image')
    .set(bearer(token))
    .attach('file', content, { filename, contentType });
  if (res.status === 200) {
    // Remember the stored name so afterEach can remove the real file.
    const holder = [...repo.__users.values()].find(
      (u) => u.profile_image_stored_name !== null,
    );
    if (holder) uploadedImages.push(holder.profile_image_stored_name as string);
  }
  return res;
}

// ---------------------------------------------------------------------------
// GET /api/profile
// ---------------------------------------------------------------------------
describe('GET /api/profile', () => {
  test('requires authentication (401)', async () => {
    await request(app).get('/api/profile').expect(401);
  });

  test('returns the profile with readiness for an incomplete profile', async () => {
    const id = await seedStudent();
    const token = tokenFor(id);

    const res = await request(app).get('/api/profile').set(bearer(token));

    expect(res.status).toBe(200);
    expect(res.body.profile).toMatchObject({
      id,
      email: expect.stringContaining('@'),
      role: 'student',
      first_name: null,
      has_profile_image: false,
    });
    expect(res.body.readiness.complete).toBe(false);
    expect(res.body.readiness.missing).toEqual([
      'first_name',
      'last_name',
      'date_of_birth',
      'gender',
      'phone',
      'previous_school',
      'current_education_level',
      'profile_image',
    ]);
    // Internal storage details never leave the API.
    expect(res.body.profile).not.toHaveProperty('profile_image_stored_name');
    expect(res.body.profile).not.toHaveProperty('password_hash');
  });

  test('readiness requires every field AND the profile image', async () => {
    const id = await seedStudent();
    const token = tokenFor(id);

    await request(app)
      .patch('/api/profile')
      .set(bearer(token))
      .send({
        first_name: 'Abebe',
        last_name: 'Kebede',
        date_of_birth: '2000-05-14',
        gender: 'male',
        phone: '+251911223344',
        previous_school: 'ET Senior Secondary',
        current_education_level: 'Grade 12',
      })
      .expect(200);

    // Fields alone are not enough — the image is mandatory too.
    const fieldsOnly = await request(app).get('/api/profile').set(bearer(token));
    expect(fieldsOnly.body.readiness).toEqual({ complete: false, missing: ['profile_image'] });
    expect(fieldsOnly.body.profile.first_name).toBe('Abebe');
    expect(fieldsOnly.body.profile.date_of_birth).toBe('2000-05-14');

    // Uploading the image completes the profile.
    const uploaded = await uploadImage(token, PNG_BYTES, 'ready.png', 'image/png');
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.readiness).toEqual({ complete: true, missing: [] });
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/profile
// ---------------------------------------------------------------------------
describe('PATCH /api/profile', () => {
  test('partial update only touches provided fields', async () => {
    const id = await seedStudent();
    const token = tokenFor(id);

    await request(app)
      .patch('/api/profile')
      .set(bearer(token))
      .send({ first_name: '  Selam  ', phone: '0911223344' })
      .expect(200);

    const res = await request(app).get('/api/profile').set(bearer(token));
    expect(res.body.profile.first_name).toBe('Selam'); // trimmed
    expect(res.body.profile.phone).toBe('0911223344');
    expect(res.body.profile.last_name).toBeNull(); // untouched
    expect(res.body.readiness.missing).toContain('last_name');
    expect(res.body.readiness.missing).not.toContain('first_name');
  });

  test('unknown body keys are ignored (no mass assignment)', async () => {
    const id = await seedStudent();
    const token = tokenFor(id);

    const res = await request(app)
      .patch('/api/profile')
      .set(bearer(token))
      .send({ first_name: 'Hacker', role: 'registrar', id: 999, email: 'x@y.z' });

    expect(res.status).toBe(200);
    expect(res.body.profile.role).toBe('student');
    expect(res.body.profile.id).toBe(id);
    expect(res.body.profile.email).not.toBe('x@y.z');
  });

  test('a body with no updatable fields → 400', async () => {
    const id = await seedStudent();
    const res = await request(app)
      .patch('/api/profile')
      .set(bearer(tokenFor(id)))
      .send({ role: 'registrar', unknown: 1 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/No updatable profile fields/);
  });

  test.each([
    ['date_of_birth format', { date_of_birth: '14/05/2000' }],
    ['date_of_birth impossible date', { date_of_birth: '2000-02-31' }],
    ['date_of_birth in the future', { date_of_birth: '2999-01-01' }],
    ['first_name empty', { first_name: '   ' }],
    ['phone characters', { phone: 'call-me-maybe' }],
  ])('rejects invalid %s with 400', async (_label, body) => {
    const id = await seedStudent();
    const res = await request(app)
      .patch('/api/profile')
      .set(bearer(tokenFor(id)))
      .send(body);
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Profile image upload / download
// ---------------------------------------------------------------------------
describe('profile image', () => {
  test('upload requires a token (401)', async () => {
    await request(app)
      .post('/api/profile/image')
      .attach('file', PNG_BYTES, { filename: 'me.png', contentType: 'image/png' })
      .expect(401);
  });

  test('PNG upload → has_profile_image true, then streams the same bytes', async () => {
    const id = await seedStudent();
    const token = tokenFor(id);

    const res = await uploadImage(token, PNG_BYTES, 'me.png', 'image/png');
    expect(res.status).toBe(200);
    expect(res.body.profile.has_profile_image).toBe(true);

    const got = await request(app)
      .get('/api/profile/image')
      .set(bearer(token))
      .buffer(true)
      .parse((response, cb) => {
        const chunks: Buffer[] = [];
        response.on('data', (c: Buffer) => chunks.push(c));
        response.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(got.status).toBe(200);
    expect(got.headers['content-type']).toContain('image/png');
    expect(Buffer.from(got.body)).toEqual(PNG_BYTES);
  });

  test('replacing the image deletes the previous file', async () => {
    const id = await seedStudent();
    const token = tokenFor(id);

    const first = await uploadImage(token, JPEG_BYTES, 'a.jpg', 'image/jpeg');
    expect(first.status).toBe(200);
    const firstName = [...repo.__users.values()].find((u) => u.id === id)!
      .profile_image_stored_name as string;
    const firstPath = path.join(config.uploadDir, 'profile-images', firstName);
    expect(fs.existsSync(firstPath)).toBe(true);

    const second = await uploadImage(token, PNG_BYTES, 'b.png', 'image/png');
    expect(second.status).toBe(200);
    expect(fs.existsSync(firstPath)).toBe(false); // replaced file removed
    const secondName = [...repo.__users.values()].find((u) => u.id === id)!
      .profile_image_stored_name as string;
    expect(secondName).not.toBe(firstName);
  });

  test('GET without an image → 404', async () => {
    const id = await seedStudent();
    const res = await request(app)
      .get('/api/profile/image')
      .set(bearer(tokenFor(id)));
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/no profile image/i);
  });

  test('unsupported type (.pdf) → 400', async () => {
    const id = await seedStudent();
    const res = await uploadImage(
      tokenFor(id),
      Buffer.from('%PDF-1.4 fake'),
      'cv.pdf',
      'application/pdf',
    );
    expect(res.status).toBe(400);
  });

  test('bytes that do not match the declared type → 400 and no orphan file', async () => {
    const id = await seedStudent();
    const res = await uploadImage(tokenFor(id), JPEG_BYTES, 'fake.png', 'image/png');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/contents do not match/i);

    const dir = path.join(config.uploadDir, 'profile-images');
    const leftovers = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    expect(leftovers).toHaveLength(0);
  });

  test('file over 2 MB → 413', async () => {
    const id = await seedStudent();
    const big = Buffer.concat([PNG_BYTES, Buffer.alloc(2 * 1024 * 1024, 1)]);
    const res = await uploadImage(tokenFor(id), big, 'big.png', 'image/png');
    expect(res.status).toBe(413);
  });

  test('empty file → 400', async () => {
    const id = await seedStudent();
    const res = await uploadImage(tokenFor(id), Buffer.alloc(0), 'empty.png', 'image/png');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/empty/i);
  });
});
