/**
 * Stage 1 onboarding — PostgreSQL integration verification (real HTTP,
 * real repositories, real submission gate — no mocks).
 *
 * Journey coverage:
 *   1. migration 005 is applied to the real schema (profile columns,
 *      document categories, active-National-ID unique index);
 *   2. profile readiness: a fresh student is missing every required field
 *      (including the mandatory profile image); PATCH fills the fields,
 *      the image upload completes readiness; validation and
 *      mass-assignment protection hold;
 *   3. the official AASTU undergraduate programme catalogue;
 *   4. categorized document uploads, National ID soft replace, category
 *      validation;
 *   5. profile image upload → stream → replace → magic-byte rejection;
 *   6. the submission gate: aggregated 409 `missing`, program-only 409,
 *      ownership 404 (no readiness leak), full pass → submit → return →
 *      resubmit, application details exposing program + categorized docs;
 *   7. a second student unblocks entirely through the HTTP API and
 *      submits successfully.
 *
 * Prerequisite: the local PostgreSQL container must be running and
 * migrations applied (`npm run migrate`). NOT part of `npm test`; run with:
 *
 *   npm run test:integration
 *
 * Data policy: creates uniquely identified synthetic rows only and deletes
 * exactly those rows (plus this run's stored upload files) afterwards —
 * existing project data is never modified or deleted.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Response as SuperagentResponse } from 'superagent';

import { createApp } from '../src/app';
import { query, closePool } from '../src/core/db';
import { config } from '../src/core/config';
import { validateJsonResponse } from './openapi-contract';
import {
  CATALOGUE_PROGRAMS,
  completeStudentProfile,
} from './onboarding-fixtures';

const app = createApp();

// Unique per run so every created row can be identified and removed safely.
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const student1Email = `itest-onb-student1-${runId}@test.local`;
const student2Email = `itest-onb-student2-${runId}@test.local`;
const registrarEmail = `itest-onb-registrar-${runId}@test.local`;
const PASSWORD = 'Itest-onb-pw-2026'; // synthetic, test-only

const PROGRAM = CATALOGUE_PROGRAMS[0]; // 'Architecture'
const NON_CATALOGUE_PROGRAM = `ITest Onb NonCatalogue ${runId}`;

let student1Id: number | null = null;
let student2Id: number | null = null;
let registrarId: number | null = null;
let student1Token = '';
let student2Token = '';
let registrarToken = '';

/** Application ids created by THIS run (targeted cleanup). */
const applicationIds: number[] = [];
/** student1's canonical-program application (the happy-path journey). */
let readyAppId = 0;
/** student1's non-catalogue application (program-only gate failure). */
let blockedAppId = 0;
/** student2's application (aggregate gate failure → later unblocked). */
let student2AppId = 0;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 1),
]);
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(64, 2),
]);
const TEXT_BYTES = Buffer.from('this is definitely not an image');

/** Collect a binary response body (profile image streaming). */
const binaryParser = (
  res: SuperagentResponse,
  cb: (err: Error | null, body: any) => void,
): void => {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

beforeAll(async () => {
  // 1. Registrar inserted directly (the register endpoint only creates
  //    students); synthetic bcrypt hash, no project credentials involved.
  const hash = await bcrypt.hash(PASSWORD, 4);
  const registrar = await query<{ id: number }>(
    `INSERT INTO users (email, password_hash, full_name, role)
     VALUES ($1, $2, $3, 'registrar')
     RETURNING id`,
    [registrarEmail, hash, 'ITest Onb Registrar'],
  );
  registrarId = registrar.rows[0].id;

  // 2. Two students through the actual API; real logins for everyone.
  const register1 = await request(app)
    .post('/api/auth/register')
    .send({ email: student1Email, password: PASSWORD, name: 'ITest Onb Student One' });
  expect(register1.status).toBe(201);
  student1Id = register1.body.user.id as number;

  const register2 = await request(app)
    .post('/api/auth/register')
    .send({ email: student2Email, password: PASSWORD, name: 'ITest Onb Student Two' });
  expect(register2.status).toBe(201);
  student2Id = register2.body.user.id as number;

  const login1 = await request(app)
    .post('/api/auth/login')
    .send({ email: student1Email, password: PASSWORD });
  expect(login1.status).toBe(200);
  student1Token = login1.body.token;

  const login2 = await request(app)
    .post('/api/auth/login')
    .send({ email: student2Email, password: PASSWORD });
  expect(login2.status).toBe(200);
  student2Token = login2.body.token;

  const registrarLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: registrarEmail, password: PASSWORD });
  expect(registrarLogin.status).toBe(200);
  registrarToken = registrarLogin.body.token;

  // 3. Applications for both students (still draft — submitted in tests).
  const created1 = await request(app)
    .post('/api/applications')
    .set(bearer(student1Token))
    .send({ program_name: PROGRAM });
  expect(created1.status).toBe(201);
  readyAppId = created1.body.application.id as number;
  applicationIds.push(readyAppId);

  const createdBlocked = await request(app)
    .post('/api/applications')
    .set(bearer(student1Token))
    .send({ program_name: NON_CATALOGUE_PROGRAM });
  expect(createdBlocked.status).toBe(201);
  blockedAppId = createdBlocked.body.application.id as number;
  applicationIds.push(blockedAppId);

  const created2 = await request(app)
    .post('/api/applications')
    .set(bearer(student2Token))
    .send({ program_name: PROGRAM });
  expect(created2.status).toBe(201);
  student2AppId = created2.body.application.id as number;
  applicationIds.push(student2AppId);
});

afterAll(async () => {
  // Remove ONLY this run's rows and stored files, in FK-safe order.
  try {
    const userIds = [student1Id, student2Id, registrarId].filter(
      (value): value is number => value !== null,
    );
    // The last test ends right after a submit: its registrar fan-out is
    // fire-and-forget, so give the in-process handler a moment to finish
    // BEFORE the deletes (otherwise the rows land after the purge and
    // application_id becomes NULL — an orphan).
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (applicationIds.length > 0) {
      // Notifications first (application_id is ON DELETE SET NULL).
      await query('DELETE FROM notifications WHERE application_id = ANY($1::bigint[])', [
        applicationIds,
      ]);
      // Stored upload files (documents live in uploadDir, profile images
      // in uploadDir/profile-images) — best-effort, fixture rows have no file.
      const { rows: docRows } = await query<{ stored_name: string }>(
        'SELECT stored_name FROM documents WHERE application_id = ANY($1::bigint[])',
        [applicationIds],
      );
      for (const row of docRows) {
        await fs.promises
          .unlink(path.join(config.uploadDir, row.stored_name))
          .catch(() => undefined);
      }
      if (userIds.length > 0) {
        const { rows: userRows } = await query<{ profile_image_stored_name: string | null }>(
          'SELECT profile_image_stored_name FROM users WHERE id = ANY($1::bigint[])',
          [userIds],
        );
        for (const row of userRows) {
          if (row.profile_image_stored_name) {
            await fs.promises
              .unlink(
                path.join(config.uploadDir, 'profile-images', row.profile_image_stored_name),
              )
              .catch(() => undefined);
          }
        }
      }
      // applications (documents + history cascade), users last.
      await query('DELETE FROM applications WHERE id = ANY($1::bigint[])', [applicationIds]);
    }
    if (userIds.length > 0) {
      await query('DELETE FROM notifications WHERE user_id = ANY($1::bigint[])', [userIds]);
      await query('DELETE FROM users WHERE id = ANY($1::bigint[])', [userIds]);
    }
  } finally {
    await closePool();
  }
});

test('migration 005: profile columns, document categories and the active National ID index exist', async () => {
  const userColumns = await query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users'
        AND column_name IN ('first_name', 'last_name', 'date_of_birth', 'gender',
                            'phone', 'previous_school', 'current_education_level',
                            'profile_image_stored_name', 'profile_updated_at')`,
  );
  expect(userColumns.rows).toHaveLength(9);

  const docColumns = await query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'documents'
        AND column_name IN ('category', 'is_active', 'replaced_at')`,
  );
  expect(docColumns.rows).toHaveLength(3);

  const indexes = await query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes
      WHERE tablename = 'documents' AND indexname = 'uq_documents_active_national_id'`,
  );
  expect(indexes.rows).toHaveLength(1);
});

test('GET /api/profile: a fresh student is missing every required field', async () => {
  const res = await request(app)
    .get('/api/profile')
    .set(bearer(student2Token))
    .expect(200);
  validateJsonResponse('/api/profile', 'get', 200, res.body);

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
  expect(res.body.profile.email).toBe(student2Email);
  expect(res.body.profile.role).toBe('student');
  expect(res.body.profile.has_profile_image).toBe(false);
});

test('PATCH /api/profile fills every field; readiness then needs only the image', async () => {
  const fields = {
    first_name: 'Onb',
    last_name: 'Student',
    date_of_birth: '2001-04-15',
    gender: 'other',
    phone: '+251911000111',
    previous_school: 'Onb Secondary School',
    current_education_level: 'Grade 12',
  };
  const patched = await request(app)
    .patch('/api/profile')
    .set(bearer(student1Token))
    .send(fields)
    .expect(200);
  validateJsonResponse('/api/profile', 'patch', 200, patched.body);
  // The profile image is mandatory: fields alone leave exactly one key.
  expect(patched.body.readiness).toEqual({ complete: false, missing: ['profile_image'] });
  expect(patched.body.profile).toMatchObject(fields);

  const reread = await request(app)
    .get('/api/profile')
    .set(bearer(student1Token))
    .expect(200);
  validateJsonResponse('/api/profile', 'get', 200, reread.body);
  expect(reread.body.readiness).toEqual({ complete: false, missing: ['profile_image'] });
  expect(reread.body.profile).toMatchObject(fields);
});

test('PATCH /api/profile validates input and ignores non-profile keys', async () => {
  // Invalid calendar date.
  await request(app)
    .patch('/api/profile')
    .set(bearer(student1Token))
    .send({ date_of_birth: '2001-02-31' })
    .expect(400);

  // Future date.
  await request(app)
    .patch('/api/profile')
    .set(bearer(student1Token))
    .send({ date_of_birth: '2999-01-01' })
    .expect(400);

  // Empty text field.
  await request(app)
    .patch('/api/profile')
    .set(bearer(student1Token))
    .send({ first_name: '   ' })
    .expect(400);

  // Only unknown keys → nothing to update.
  const unknownOnly = await request(app)
    .patch('/api/profile')
    .set(bearer(student1Token))
    .send({ role: 'registrar', id: 999 })
    .expect(400);
  expect(unknownOnly.body.error).toMatch(/No updatable profile fields/);

  // Unknown keys alongside a valid field are silently ignored (role kept).
  const mixed = await request(app)
    .patch('/api/profile')
    .set(bearer(student1Token))
    .send({ first_name: 'Onb', role: 'registrar', id: 999 })
    .expect(200);
  expect(mixed.body.profile.role).toBe('student');
  expect(mixed.body.profile.id).toBe(student1Id);
});

test('GET /api/programs returns the official AASTU catalogue', async () => {
  const res = await request(app)
    .get('/api/programs')
    .set(bearer(student1Token))
    .expect(200);
  validateJsonResponse('/api/programs', 'get', 200, res.body);
  expect([...res.body.programs].sort()).toEqual([...CATALOGUE_PROGRAMS].sort());
  // Exactly the 13 officially listed undergraduate programmes — no
  // invented, legacy or MSc entries.
  expect(res.body.programs).toHaveLength(13);
});

test('categorized uploads: National ID + education certificate, list exposes categories', async () => {
  const nationalId = await request(app)
    .post(`/api/applications/${readyAppId}/documents`)
    .set(bearer(student1Token))
    .attach('file', JPEG_BYTES, 'national-id.jpg')
    .field('category', 'national_id')
    .expect(201);
  validateJsonResponse('/api/applications/{applicationId}/documents', 'post', 201, nationalId.body);
  expect(nationalId.body.document).toMatchObject({
    application_id: readyAppId,
    original_name: 'national-id.jpg',
    mime_type: 'image/jpeg',
    category: 'national_id',
    is_active: true,
    uploaded_by: student1Id,
  });

  const certificate = await request(app)
    .post(`/api/applications/${readyAppId}/documents`)
    .set(bearer(student1Token))
    .attach('file', Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(32, 3)]), 'certificate.pdf')
    .field('category', 'education_certificate')
    .expect(201);
  expect(certificate.body.document).toMatchObject({
    category: 'education_certificate',
    is_active: true,
    original_name: 'certificate.pdf',
  });

  const list = await request(app)
    .get(`/api/applications/${readyAppId}/documents`)
    .set(bearer(student1Token))
    .expect(200);
  validateJsonResponse('/api/applications/{applicationId}/documents', 'get', 200, list.body);
  expect(list.body.documents).toHaveLength(2);
  for (const doc of list.body.documents) {
    expect(doc.category).toMatch(/^(national_id|education_certificate)$/);
    expect(doc.is_active).toBe(true);
    // Internal fields never leak.
    expect(doc).not.toHaveProperty('stored_name');
    expect(doc).not.toHaveProperty('replaced_at');
  }
});

test('a second National ID upload soft-replaces the first (one active row)', async () => {
  const first = await request(app)
    .get(`/api/applications/${readyAppId}/documents`)
    .set(bearer(student1Token))
    .expect(200);
  const firstNationalId = first.body.documents.find(
    (doc: { category: string }) => doc.category === 'national_id',
  );
  expect(firstNationalId.is_active).toBe(true);

  const replacement = await request(app)
    .post(`/api/applications/${readyAppId}/documents`)
    .set(bearer(student1Token))
    .attach('file', PNG_BYTES, 'national-id-new.png')
    .field('category', 'national_id')
    .expect(201);
  expect(replacement.body.document.id).not.toBe(firstNationalId.id);
  expect(replacement.body.document.is_active).toBe(true);

  const after = await request(app)
    .get(`/api/applications/${readyAppId}/documents`)
    .set(bearer(student1Token))
    .expect(200);
  const nationalIds = after.body.documents.filter(
    (doc: { category: string }) => doc.category === 'national_id',
  );
  expect(nationalIds).toHaveLength(2);
  const active = nationalIds.filter((doc: { is_active: boolean }) => doc.is_active);
  expect(active).toHaveLength(1);
  expect(active[0].id).toBe(replacement.body.document.id);
  const inactive = nationalIds.filter((doc: { is_active: boolean }) => !doc.is_active);
  expect(inactive[0].id).toBe(firstNationalId.id);
  // Education certificate untouched by the replace.
  expect(
    after.body.documents.filter(
      (doc: { category: string }) => doc.category === 'education_certificate',
    ),
  ).toHaveLength(1);
});

test('unknown document category → 400 and no row is created', async () => {
  const before = await request(app)
    .get(`/api/applications/${readyAppId}/documents`)
    .set(bearer(student1Token))
    .expect(200);

  await request(app)
    .post(`/api/applications/${readyAppId}/documents`)
    .set(bearer(student1Token))
    .attach('file', TEXT_BYTES, 'transcript.txt')
    .field('category', 'transcript')
    .expect(400);

  const after = await request(app)
    .get(`/api/applications/${readyAppId}/documents`)
    .set(bearer(student1Token))
    .expect(200);
  expect(after.body.documents).toHaveLength(before.body.documents.length);
});

test('profile image: upload, stream, replace and magic-byte rejection', async () => {
  // Upload a PNG — this is the last missing readiness key for student1.
  const uploaded = await request(app)
    .post('/api/profile/image')
    .set(bearer(student1Token))
    .attach('file', PNG_BYTES, 'avatar.png')
    .expect(200);
  validateJsonResponse('/api/profile/image', 'post', 200, uploaded.body);
  expect(uploaded.body.profile.has_profile_image).toBe(true);
  expect(uploaded.body.readiness).toEqual({ complete: true, missing: [] });

  // Stream it back with the right type and identical bytes.
  const streamed = await request(app)
    .get('/api/profile/image')
    .set(bearer(student1Token))
    .buffer(true)
    .parse(binaryParser)
    .expect(200);
  expect(streamed.headers['content-type']).toBe('image/png');
  expect(Buffer.compare(streamed.body as Buffer, PNG_BYTES)).toBe(0);

  // Replace with a JPEG — still exactly one image, now JPEG bytes.
  const replaced = await request(app)
    .post('/api/profile/image')
    .set(bearer(student1Token))
    .attach('file', JPEG_BYTES, 'avatar.jpg')
    .expect(200);
  expect(replaced.body.profile.has_profile_image).toBe(true);
  const streamedJpeg = await request(app)
    .get('/api/profile/image')
    .set(bearer(student1Token))
    .buffer(true)
    .parse(binaryParser)
    .expect(200);
  expect(streamedJpeg.headers['content-type']).toBe('image/jpeg');
  expect(Buffer.compare(streamedJpeg.body as Buffer, JPEG_BYTES)).toBe(0);

  // Bytes that are not an image are rejected.
  await request(app)
    .post('/api/profile/image')
    .set(bearer(student1Token))
    .attach('file', TEXT_BYTES, 'fake.png')
    .expect(400);

  // The rejected upload left the previous image in place.
  const afterReject = await request(app)
    .get('/api/profile/image')
    .set(bearer(student1Token))
    .buffer(true)
    .parse(binaryParser)
    .expect(200);
  expect(Buffer.compare(afterReject.body as Buffer, JPEG_BYTES)).toBe(0);
});

test('gate: incomplete student gets 409 with every missing readiness key', async () => {
  const res = await request(app)
    .post(`/api/applications/${student2AppId}/submit`)
    .set(bearer(student2Token))
    .expect(409);
  validateJsonResponse('/api/applications/{id}/submit', 'post', 409, res.body);
  expect(res.body.error).toMatch(/cannot be submitted yet/);
  // Profile fields + profile image first, then documents; program is
  // canonical so absent.
  expect(res.body.missing).toEqual([
    'first_name',
    'last_name',
    'date_of_birth',
    'gender',
    'phone',
    'previous_school',
    'current_education_level',
    'profile_image',
    'national_id_document',
    'education_certificate_document',
  ]);

  // No side effects: still draft, only the create row in history.
  const status = await query<{ status: string }>(
    'SELECT status FROM applications WHERE id = $1',
    [student2AppId],
  );
  expect(status.rows[0].status).toBe('draft');
  const history = await query<{ action: string }>(
    'SELECT action FROM application_status_history WHERE application_id = $1 ORDER BY id',
    [student2AppId],
  );
  expect(history.rows.map((row) => row.action)).toEqual(['create']);
});

test('gate: non-catalogue program alone blocks with missing = [program_name]', async () => {
  // Give THIS application its documents too, so the program is the only
  // unmet readiness key for the profile-complete student1.
  await request(app)
    .post(`/api/applications/${blockedAppId}/documents`)
    .set(bearer(student1Token))
    .attach('file', JPEG_BYTES, 'blocked-national-id.jpg')
    .field('category', 'national_id')
    .expect(201);
  await request(app)
    .post(`/api/applications/${blockedAppId}/documents`)
    .set(bearer(student1Token))
    .attach('file', Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(16, 5)]), 'blocked-cert.pdf')
    .field('category', 'education_certificate')
    .expect(201);

  const res = await request(app)
    .post(`/api/applications/${blockedAppId}/submit`)
    .set(bearer(student1Token))
    .expect(409);
  validateJsonResponse('/api/applications/{id}/submit', 'post', 409, res.body);
  expect(res.body.missing).toEqual(['program_name']);

  const status = await query<{ status: string }>(
    'SELECT status FROM applications WHERE id = $1',
    [blockedAppId],
  );
  expect(status.rows[0].status).toBe('draft');
});

test('gate: another student gets 404 with no readiness detail', async () => {
  const res = await request(app)
    .post(`/api/applications/${readyAppId}/submit`)
    .set(bearer(student2Token))
    .expect(404);
  expect(res.body).not.toHaveProperty('missing');
  expect(res.body.error).toMatch(/not found/i);
});

test('fully ready: submit → return → resubmit all pass the gate', async () => {
  const submitted = await request(app)
    .post(`/api/applications/${readyAppId}/submit`)
    .set(bearer(student1Token))
    .expect(200);
  validateJsonResponse('/api/applications/{id}/submit', 'post', 200, submitted.body);
  expect(submitted.body.application.status).toBe('submitted');

  // Registrar returns it for adjustment.
  const returned = await request(app)
    .post(`/api/applications/${readyAppId}/review`)
    .set(bearer(registrarToken))
    .send({ decision: 'return', comment: 'onboarding: adjust documents' })
    .expect(200);
  expect(returned.body.application.status).toBe('needs_adjustment');

  // Resubmit passes the gate again (readiness unchanged, still complete).
  const resubmitted = await request(app)
    .post(`/api/applications/${readyAppId}/resubmit`)
    .set(bearer(student1Token))
    .expect(200);
  validateJsonResponse('/api/applications/{id}/resubmit', 'post', 200, resubmitted.body);
  expect(resubmitted.body.application.status).toBe('submitted');

  const history = await query<{ action: string }>(
    'SELECT action FROM application_status_history WHERE application_id = $1 ORDER BY id',
    [readyAppId],
  );
  expect(history.rows.map((row) => row.action)).toEqual(['create', 'submit', 'return', 'resubmit']);
});

test('application details expose the selected program and categorized documents', async () => {
  const detail = await request(app)
    .get(`/api/applications/${readyAppId}`)
    .set(bearer(student1Token))
    .expect(200);
  validateJsonResponse('/api/applications/{id}', 'get', 200, detail.body);
  expect(detail.body.application.program_name).toBe(PROGRAM);

  const docs = await request(app)
    .get(`/api/applications/${readyAppId}/documents`)
    .set(bearer(student1Token))
    .expect(200);
  const rows = docs.body.documents as Array<{ category: string; is_active: boolean }>;
  // Exactly one ACTIVE row per required category — the replaced National ID
  // stays visible as inactive history.
  const activeCategories = rows
    .filter((doc) => doc.is_active)
    .map((doc) => doc.category)
    .sort();
  expect(activeCategories).toEqual(['education_certificate', 'national_id']);
  expect(rows.filter((doc) => doc.category === 'national_id' && doc.is_active)).toHaveLength(1);
  expect(rows.filter((doc) => doc.category === 'national_id' && !doc.is_active)).toHaveLength(1);
  expect(rows.filter((doc) => doc.category === 'education_certificate')).toHaveLength(1);
});

test('student2 unblocks entirely through the HTTP API and submits', async () => {
  // 1. Complete the profile: fields via PATCH, then the mandatory image.
  const patched = await request(app)
    .patch('/api/profile')
    .set(bearer(student2Token))
    .send({
      first_name: 'Second',
      last_name: 'Student',
      date_of_birth: '2002-07-20',
      gender: 'female',
      phone: '+251922000222',
      previous_school: 'Onb Secondary School',
      current_education_level: 'Grade 12',
    })
    .expect(200);
  expect(patched.body.readiness).toEqual({ complete: false, missing: ['profile_image'] });

  const image = await request(app)
    .post('/api/profile/image')
    .set(bearer(student2Token))
    .attach('file', PNG_BYTES, 's2-avatar.png')
    .expect(200);
  expect(image.body.readiness).toEqual({ complete: true, missing: [] });

  // 2. Upload both required documents.
  await request(app)
    .post(`/api/applications/${student2AppId}/documents`)
    .set(bearer(student2Token))
    .attach('file', JPEG_BYTES, 's2-national-id.jpg')
    .field('category', 'national_id')
    .expect(201);
  await request(app)
    .post(`/api/applications/${student2AppId}/documents`)
    .set(bearer(student2Token))
    .attach('file', Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(16, 4)]), 's2-cert.pdf')
    .field('category', 'education_certificate')
    .expect(201);

  // 3. The same submit that 409'd before now passes.
  const submitted = await request(app)
    .post(`/api/applications/${student2AppId}/submit`)
    .set(bearer(student2Token))
    .expect(200);
  expect(submitted.body.application.status).toBe('submitted');
});
