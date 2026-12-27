/**
 * Notification Component — PostgreSQL integration verification.
 *
 * Verifies the REAL implementation end to end: actual HTTP endpoints, real
 * Notification repository (transactions + ON CONFLICT), real createApp()
 * EventBus wiring, real Authentication registrar fan-out port — no mocks.
 *
 * Prerequisite: the local PostgreSQL container must be running and
 * migrations applied (`npm run migrate`). NOT part of `npm test`; run with:
 *
 *   npm run test:integration
 *
 * Data policy: creates uniquely identified synthetic rows only (registrar,
 * student, application, notifications) and deletes exactly those rows
 * afterwards — existing project data is never modified or deleted.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';

import { createApp } from '../src/app';
import { eventBus, EventMap } from '../src/core/eventBus';
import { query, closePool } from '../src/core/db';
import * as repository from '../src/components/notifications/repository';
import { completeStudentProfile, seedRequiredDocuments } from './onboarding-fixtures';

const app = createApp();

// Unique per run so every created row can be identified and removed safely.
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const studentEmail = `itest-notif-student-${runId}@test.local`;
const registrarEmail = `itest-notif-registrar-${runId}@test.local`;
const PASSWORD = 'Inotification-pw-2026'; // synthetic, test-only

// Stage 1 gate: the submit in test 2 needs a verified-catalogue program.
const PROGRAM = 'Chemical Engineering';

let studentId: number | null = null;
let registrarId: number | null = null;
let applicationId: number | null = null;
let studentToken = '';
let registrarToken = '';
/** Unique per run: notification ids derive from it (no payments table rows). */
let paymentId = 0;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Poll until `check` passes — fire-and-forget handlers finish out of band. */
async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  // 10 s: seven integration suites share one PostgreSQL container, so the
  // fan-out handler occasionally queues behind heavy parallel load.
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

/** Poll an unread count until two consecutive readings agree (fan-out settled). */
async function stableUnreadCount(token: string): Promise<number> {
  let previous = -1;
  for (let i = 0; i < 100; i++) {
    const res = await request(app)
      .get('/api/notifications/unread-count')
      .set(bearer(token))
      .expect(200);
    const count = res.body.count as number;
    if (count === previous) return count;
    previous = count;
    await new Promise((r) => setTimeout(r, 50));
  }
  return previous;
}

beforeAll(async () => {
  // 1. Registrar inserted directly (the register endpoint only creates
  //    students); synthetic bcrypt hash, no project credentials involved.
  const hash = await bcrypt.hash(PASSWORD, 4);
  const registrar = await query<{ id: number }>(
    `INSERT INTO users (email, password_hash, full_name, role)
     VALUES ($1, $2, $3, 'registrar')
     RETURNING id`,
    [registrarEmail, hash, 'ITest Notif Registrar'],
  );
  registrarId = registrar.rows[0].id;

  // 2. Student through the actual API; real logins for both roles.
  const register = await request(app)
    .post('/api/auth/register')
    .send({ email: studentEmail, password: PASSWORD, name: 'ITest Notif Student' });
  expect(register.status).toBe(201);
  studentId = register.body.user.id;
  // Stage 1 gate: complete profile required before the submit in test 2.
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

  // 3. Application created through the API (still draft — submitted in test 2).
  const created = await request(app)
    .post('/api/applications')
    .set(bearer(studentToken))
    .send({ program_name: PROGRAM });
  expect(created.status).toBe(201);
  applicationId = created.body.application.id;
  // Stage 1 gate: required documents for the submit in test 2.
  await seedRequiredDocuments(applicationId as number, studentId as number);
  paymentId = created.body.application.id as number; // unique per run (app ids are unique)
});

afterAll(async () => {
  // Remove ONLY this run's rows. Fan-out rows may belong to OTHER registrar
  // accounts (the port notifies every registrar), so they are cleaned by
  // application_id; user-owned rows additionally cascade with the users.
  try {
    if (applicationId !== null) {
      await query('DELETE FROM notifications WHERE application_id = $1', [
        applicationId,
      ]);
    }
    await query(
      `DELETE FROM notifications
        WHERE dedup_key = $1
           OR dedup_key IN ($2, $3)
           OR user_id = ANY($4::bigint[])`,
      [
        `payment.confirmed:${paymentId}`,
        `notification-atomic-valid:${runId}`,
        `notification-atomic-invalid:${runId}`,
        [studentId, registrarId].filter((v): v is number => v !== null),
      ],
    );
    if (applicationId !== null) {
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

test('migration 004 (dedup_key) is applied to the real schema', async () => {
  const columns = await query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'notifications' AND column_name = 'dedup_key'`,
  );
  expect(columns.rows).toHaveLength(1);

  const indexes = await query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes
      WHERE tablename = 'notifications' AND indexdef LIKE '%dedup_key%'`,
  );
  expect(indexes.rows.length).toBeGreaterThan(0); // UNIQUE constraint present
});

test('HTTP submit → real fan-out: student + registrar rows, correct content', async () => {
  expect(applicationId).not.toBeNull();

  const submitted = await request(app)
    .post(`/api/applications/${applicationId}/submit`)
    .set(bearer(studentToken));
  expect(submitted.status).toBe(200);

  // The handler runs after the response (fire-and-forget) — poll for it.
  // NOTE: other integration files run in parallel and may create/delete
  // registrar accounts, so the assertions below never depend on the global
  // registrar count — only on this run's own rows.
  await waitFor(async () => {
    const rows = await query<{ user_id: number }>(
      'SELECT user_id FROM notifications WHERE application_id = $1 AND user_id = $2',
      [applicationId, studentId],
    );
    return rows.rows.length === 1;
  }, 'student submitted notification');

  const studentRows = await query<{ type: string; message: string; dedup_key: string }>(
    `SELECT type, message, dedup_key FROM notifications
      WHERE application_id = $1 AND user_id = $2`,
    [applicationId, studentId],
  );
  expect(studentRows.rows).toHaveLength(1);
  expect(studentRows.rows[0]).toMatchObject({
    type: 'application.submitted',
    message: 'Application submitted for review',
    dedup_key: `application.submitted:${applicationId}:student`,
  });

  // This run's registrar received the fan-out exactly once…
  const registrarRows = await query<{ message: string; dedup_key: string }>(
    `SELECT message, dedup_key FROM notifications
      WHERE application_id = $1 AND user_id = $2`,
    [applicationId, registrarId],
  );
  expect(registrarRows.rows).toHaveLength(1);
  expect(registrarRows.rows[0]).toMatchObject({
    message: 'New application awaiting review',
    dedup_key: `application.submitted:${applicationId}:registrar:${registrarId}`,
  });

  // …and every row of this application's fan-out is well-formed.
  const all = await query<{ user_id: number; type: string; message: string }>(
    'SELECT user_id, type, message FROM notifications WHERE application_id = $1',
    [applicationId],
  );
  expect(all.rows.length).toBeGreaterThanOrEqual(2);
  for (const row of all.rows) {
    expect(row.type).toBe('application.submitted');
    expect(
      row.user_id === studentId
        ? row.message === 'Application submitted for review'
        : row.message === 'New application awaiting review',
    ).toBe(true);
  }
});

test('duplicate payment.confirmed delivery → exactly one row (real ON CONFLICT)', async () => {
  const payload: EventMap['payment.confirmed'] = {
    applicationId: applicationId!,
    userId: studentId!,
    paymentId,
    amount: 5000,
    txId: `MOCK-TX-${paymentId}`,
    confirmedAt: new Date().toISOString(),
  };

  const first = await eventBus.publishAck('payment.confirmed', payload);
  expect(first.acked).toBe(1);
  const second = await eventBus.publishAck('payment.confirmed', payload);
  expect(second.acked).toBe(1); // duplicate is a no-op, not an error

  const rows = await query<{ id: number; user_id: number; message: string }>(
    'SELECT id, user_id, message FROM notifications WHERE dedup_key = $1',
    [`payment.confirmed:${paymentId}`],
  );
  expect(rows.rows).toHaveLength(1);
  expect(rows.rows[0]).toMatchObject({
    user_id: studentId,
    message: 'Payment confirmed — registration complete',
  });
});

test('atomic batch: a failing batch rolls back — no partial fan-out', async () => {
  const validKey = `notification-atomic-valid:${runId}`;
  const invalidKey = `notification-atomic-invalid:${runId}`;

  await expect(
    repository.insertBatch([
      {
        userId: studentId!,
        type: 'application.submitted',
        message: 'should be rolled back',
        applicationId: applicationId!,
        dedupKey: validKey,
      },
      {
        // NOT NULL violation on user_id — fails mid-transaction.
        userId: null as unknown as number,
        type: 'application.submitted',
        message: 'poisons the batch',
        applicationId: applicationId!,
        dedupKey: invalidKey,
      },
    ]),
  ).rejects.toThrow();

  const rows = await query(
    'SELECT 1 FROM notifications WHERE dedup_key = ANY($1::text[])',
    [[validKey, invalidKey]],
  );
  expect(rows.rows).toHaveLength(0); // first row rolled back with the batch
});

test('HTTP endpoints work against real SQL (list, count, mark-read)', async () => {
  // Student list: submitted fan-out + payment row (both from earlier tests).
  const list = await request(app)
    .get('/api/notifications')
    .set(bearer(studentToken))
    .expect(200);
  expect(list.body.notifications.length).toBeGreaterThanOrEqual(2);
  const types = list.body.notifications.map((n: any) => n.type);
  expect(types).toContain('application.submitted');
  expect(types).toContain('payment.confirmed');

  const count = await request(app)
    .get('/api/notifications/unread-count')
    .set(bearer(studentToken))
    .expect(200);
  expect(count.body.count).toBe(list.body.notifications.length); // none read yet

  // Registrar sees the fan-out row through real SQL too.
  const registrarList = await request(app)
    .get('/api/notifications')
    .set(bearer(registrarToken))
    .expect(200);
  expect(
    registrarList.body.notifications.some(
      (n: any) =>
        n.type === 'application.submitted' && n.applicationId === applicationId,
    ),
  ).toBe(true);

  // Mark one of the student's rows read → 200, isRead true, count drops.
  const target = list.body.notifications[0];
  const read = await request(app)
    .post(`/api/notifications/${target.id}/read`)
    .set(bearer(studentToken))
    .expect(200);
  expect(read.body.notification.isRead).toBe(true);

  const afterCount = await request(app)
    .get('/api/notifications/unread-count')
    .set(bearer(studentToken))
    .expect(200);
  expect(afterCount.body.count).toBe(count.body.count - 1);

  // Idempotent re-read → still 200.
  await request(app)
    .post(`/api/notifications/${target.id}/read`)
    .set(bearer(studentToken))
    .expect(200);

  // Ownership: the registrar's row cannot be marked read by the student.
  const foreign = registrarList.body.notifications[0];
  await request(app)
    .post(`/api/notifications/${foreign.id}/read`)
    .set(bearer(studentToken))
    .expect(404);

  // The registrar's row is untouched (verified directly — other integration
  // files run in parallel and may add rows to this registrar's feed).
  const stillUnread = await query<{ is_read: boolean }>(
    'SELECT is_read FROM notifications WHERE id = $1',
    [foreign.id],
  );
  expect(stillUnread.rows).toHaveLength(1);
  expect(stillUnread.rows[0].is_read).toBe(false);

  // Bulk mark-all-as-read against real SQL: only the caller's rows change.
  // First let any still-in-flight fire-and-forget fan-out settle — seven
  // suites share one PostgreSQL container, so a handler can land mid-test.
  await stableUnreadCount(studentToken);
  const registrarUnread = await stableUnreadCount(registrarToken);
  expect(registrarUnread).toBeGreaterThanOrEqual(1); // fan-out row unread

  const bulk = await request(app)
    .post('/api/notifications/read-all')
    .set(bearer(studentToken))
    .expect(200);
  expect(bulk.body.updated).toBeGreaterThanOrEqual(1);

  // Real UPDATE ... WHERE user_id = caller AND is_read = false → zero left.
  const studentUnread = await query<{ count: string }>(
    'SELECT count(*) AS count FROM notifications WHERE user_id = $1 AND is_read = false',
    [studentId],
  );
  expect(Number(studentUnread.rows[0].count)).toBe(0);

  // Caller-scoped: the registrar's KNOWN fan-out row is still unread — the
  // student's bulk UPDATE never touched another user's rows (checked by id,
  // immune to any late insert that merely adds to the registrar's count).
  const foreignStillUnread = await query<{ is_read: boolean }>(
    'SELECT is_read FROM notifications WHERE id = $1',
    [foreign.id],
  );
  expect(foreignStillUnread.rows).toHaveLength(1);
  expect(foreignStillUnread.rows[0].is_read).toBe(false);

  // Idempotent against real SQL: nothing unread → updated 0.
  const bulkAgain = await request(app)
    .post('/api/notifications/read-all')
    .set(bearer(studentToken))
    .expect(200);
  expect(bulkAgain.body.updated).toBe(0);

  // The registrar can bulk-mark their own rows too. Settled count first,
  // then >= : parallel suites' fan-outs target EVERY registrar (see the
  // NOTE in test 2), so a cross-suite insert can only add to this figure
  // between our reading and the call — never reduce it.
  const registrarSettled = await stableUnreadCount(registrarToken);
  const registrarBulk = await request(app)
    .post('/api/notifications/read-all')
    .set(bearer(registrarToken))
    .expect(200);
  expect(registrarBulk.body.updated).toBeGreaterThanOrEqual(registrarSettled);
});
