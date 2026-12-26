/**
 * Review Workflow — PostgreSQL concurrency integration verification.
 *
 * Verifies the REAL optimistic-lock implementation (conditional UPDATE inside
 * one transaction) end to end: actual HTTP endpoint, actual Application
 * Management repository/service, actual EventBus — no mocks, no in-memory
 * repository.
 *
 * Prerequisite: the local PostgreSQL container must be running
 * (`docker compose up -d db` from the repo root).
 * This file is intentionally NOT part of `npm test`; run it with:
 *
 *   npm run test:integration --prefix backend
 *
 * Data policy: creates uniquely identified synthetic rows only (registrar,
 * student, application) and deletes exactly those rows afterwards —
 * existing project data is never modified or deleted.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';

import { createApp } from '../src/app';
import { eventBus } from '../src/core/eventBus';
import { query, closePool } from '../src/core/db';
import { completeStudentProfile, seedRequiredDocuments } from './onboarding-fixtures';

const app = createApp();

// Unique per run so every created row can be identified and removed safely.
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const studentEmail = `itest-student-${runId}@test.local`;
const registrarEmail = `itest-registrar-${runId}@test.local`;
const PASSWORD = 'Itest-concurrency-pw-2026'; // synthetic, test-only

// Stage 1 gate: submit needs a verified-catalogue program name.
const PROGRAM = 'Civil Engineering';

let studentId: number | null = null;
let registrarId: number | null = null;
let applicationId: number | null = null;
let studentToken = '';
let registrarToken = '';
let historyBeforeRace = 0;

type DecidedPayload = {
  applicationId: number;
  userId: number;
  decision: 'approve' | 'reject' | 'return';
  comment: string;
  decidedBy: number;
  decidedAt: string;
};

const events: DecidedPayload[] = [];
let unsubscribe: (() => void) | null = null;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  // 1. Registrar account: inserted directly with a unique email because the
  //    public register endpoint only ever creates students. Password is a
  //    synthetic bcrypt hash — no project credentials are used or reused.
  const hash = await bcrypt.hash(PASSWORD, 4);
  const registrar = await query<{ id: number }>(
    `INSERT INTO users (email, password_hash, full_name, role)
     VALUES ($1, $2, $3, 'registrar')
     RETURNING id`,
    [registrarEmail, hash, 'ITest Registrar'],
  );
  registrarId = registrar.rows[0].id;

  // 2. Student through the actual API, then real logins for both roles.
  const register = await request(app)
    .post('/api/auth/register')
    .send({ email: studentEmail, password: PASSWORD, name: 'ITest Student' });
  expect(register.status).toBe(201);
  studentId = register.body.user.id;
  // Stage 1 gate: complete profile required before the submit below.
  await completeStudentProfile(studentId as number);

  const studentLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: studentEmail, password: PASSWORD });
  expect(studentLogin.status).toBe(200);
  studentToken = studentLogin.body.token;

  const registrarLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: registrarEmail, password: PASSWORD });
  expect(registrarLogin.status).toBe(200);
  registrarToken = registrarLogin.body.token;

  // 3. Fresh application created and submitted through the actual API.
  const created = await request(app)
    .post('/api/applications')
    .set(bearer(studentToken))
    .send({ program_name: PROGRAM });
  expect(created.status).toBe(201);
  applicationId = created.body.application.id;
  await seedRequiredDocuments(applicationId as number, studentId as number);

  const submitted = await request(app)
    .post(`/api/applications/${applicationId}/submit`)
    .set(bearer(studentToken));
  expect(submitted.status).toBe(200);
  expect(submitted.body.application.status).toBe('submitted');

  // Baseline history rows: one 'create' + one 'submit'.
  const history = await query<{ count: number }>(
    'SELECT count(*) AS count FROM application_status_history WHERE application_id = $1',
    [applicationId],
  );
  historyBeforeRace = Number(history.rows[0].count);

  unsubscribe = eventBus.subscribe('review.decided', (payload) => {
    events.push(payload);
  });
});

afterAll(async () => {
  // Always unsubscribe and remove ONLY the rows this run created — even if
  // the test failed halfway through setup. History cascades with the
  // application; users come last because applications.student_id is
  // ON DELETE RESTRICT.
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  events.length = 0;
  try {
    // The submit's registrar fan-out is fire-and-forget — settle briefly so
    // those rows exist BEFORE the purge below (otherwise they leak with a
    // NULL application_id).
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (applicationId !== null) {
      // Fan-out notifications (registrar feed) reference the application —
      // delete them first, otherwise application_id becomes NULL (ON DELETE
      // SET NULL) and the rows leak outside this run's cleanup.
      await query('DELETE FROM notifications WHERE application_id = $1', [applicationId]);
      await query('DELETE FROM applications WHERE id = $1', [applicationId]);
    }
    const userIds = [studentId, registrarId].filter(
      (value): value is number => value !== null,
    );
    if (userIds.length > 0) {
      await query('DELETE FROM users WHERE id = ANY($1::bigint[])', [userIds]);
    }
  } finally {
    await closePool();
  }
});

test('simultaneous conflicting registrar decisions: exactly one 200, one 409', async () => {
  expect(applicationId).not.toBeNull();
  expect(registrarId).not.toBeNull();
  expect(studentId).not.toBeNull();
  const appId = applicationId as number;

  // 4. Two conflicting decisions fired concurrently at the real endpoint.
  const [first, second] = await Promise.all([
    request(app)
      .post(`/api/applications/${appId}/review`)
      .set(bearer(registrarToken))
      .send({ decision: 'approve', comment: 'integration: approve' }),
    request(app)
      .post(`/api/applications/${appId}/review`)
      .set(bearer(registrarToken))
      .send({ decision: 'reject', comment: 'integration: reject' }),
  ]);

  // 5a. Exactly one 200 and exactly one 409.
  expect([first.status, second.status].sort((a, b) => a - b)).toEqual([
    200, 409,
  ]);

  const winnerDecision = first.status === 200 ? 'approve' : 'reject';
  const winnerStatus =
    winnerDecision === 'approve' ? 'approved' : 'rejected';
  const winnerComment =
    winnerDecision === 'approve'
      ? 'integration: approve'
      : 'integration: reject';

  // 5b. The application ended in exactly the winner's status (one transition).
  const appRow = await query<{ status: string }>(
    'SELECT status FROM applications WHERE id = $1',
    [appId],
  );
  expect(appRow.rows).toHaveLength(1);
  expect(appRow.rows[0].status).toBe(winnerStatus);

  // 5c. Exactly one NEW history row, and it is the winning transition.
  const history = await query<{
    from_status: string;
    to_status: string;
    action: string;
    actor_id: number;
    comment: string | null;
  }>(
    `SELECT from_status, to_status, action, actor_id, comment
       FROM application_status_history
      WHERE application_id = $1
      ORDER BY id`,
    [appId],
  );
  expect(history.rows).toHaveLength(historyBeforeRace + 1);
  const transition = history.rows[history.rows.length - 1];
  expect(transition.from_status).toBe('submitted');
  expect(transition.to_status).toBe(winnerStatus);
  expect(transition.action).toBe(winnerDecision);
  expect(transition.actor_id).toBe(registrarId);
  expect(transition.comment).toBe(winnerComment);

  // 5d. Exactly one review.decided event, matching the winning decision.
  expect(events).toHaveLength(1);
  expect(events[0]).toEqual({
    applicationId: appId,
    userId: studentId,
    decision: winnerDecision,
    comment: winnerComment,
    decidedBy: registrarId,
    decidedAt: expect.any(String),
  });
});
