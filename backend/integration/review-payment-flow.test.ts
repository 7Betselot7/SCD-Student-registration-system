/**
 * Journey integration verification (Task 10) — real PostgreSQL, real HTTP.
 *
 * End-to-end workflows through the actual Express app, real repositories,
 * real EventBus and real Notification subscriptions. Only the Chapa HTTP
 * boundary is mocked (hosted-checkout + verify) so the suite never leaves
 * the process — everything else is real:
 *
 *   A. submit → approve → initiate hosted checkout → Chapa verify SUCCESS
 *      → registered, with payment records, full status history
 *      (payment_initiated / payment_confirmed, student actor) and all four
 *      notifications;
 *   B. rejection is final — submit / resubmit / review / payment all 409
 *      with no status, history or payment side effects;
 *   C. return for adjustment → edit → resubmit — status `submitted`,
 *      history action `resubmit`, student + registrar notified;
 *   D. payment attempts on draft and submitted applications → 409 with
 *      zero payment rows and unchanged history.
 *
 * Key response bodies are validated against docs/openapi.yaml (OpenAPI
 * 3.1.0) through the shared contract helper.
 *
 * Prerequisite: the local PostgreSQL container must be running and
 * migrations applied (`npm run migrate`). NOT part of `npm test`; run with:
 *
 *   npm run test:integration
 *
 * Data policy: creates uniquely identified synthetic rows only and deletes
 * exactly those rows afterwards — existing project data is never modified
 * or deleted. Every SQL assertion is scoped to this run's application ids
 * or user ids, so parallel integration suites sharing the database are
 * unaffected.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';

// Chapa network boundary: real classes/errors, mocked HTTP — an
// integration suite must never leave the process (setupEnv additionally
// pins CHAPA_BASE_URL to a non-routable host).
jest.mock('../src/components/payments/chapa', () => {
  const actual = jest.requireActual('../src/components/payments/chapa');
  return {
    ...actual,
    initializeHosted: jest.fn(),
    verifyPayment: jest.fn(),
  };
});

import { createApp } from '../src/app';
import { eventBus, EventMap } from '../src/core/eventBus';
import { query, closePool } from '../src/core/db';
import { config } from '../src/core/config';
import * as chapa from '../src/components/payments/chapa';
import { validateJsonResponse } from './openapi-contract';
import { completeStudentProfile, seedRequiredDocuments } from './onboarding-fixtures';

const app = createApp();
const mockInitializeHosted = chapa.initializeHosted as jest.MockedFunction<
  typeof chapa.initializeHosted
>;
const mockVerifyPayment = chapa.verifyPayment as jest.MockedFunction<typeof chapa.verifyPayment>;

// Unique per run so every created row can be identified and removed safely.
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const studentEmail = `itest-flow-student-${runId}@test.local`;
const registrarEmail = `itest-flow-registrar-${runId}@test.local`;
const PASSWORD = 'Itest-flow-pw-2026'; // synthetic, test-only

// Stage 1 gate: submits/resubmits need a verified-catalogue program name.
const PROGRAM = 'Architecture';
const ADJUSTED_PROGRAM = 'Biotechnology';

let studentId: number | null = null;
let registrarId: number | null = null;
let studentToken = '';
let registrarToken = '';
/** Every application this run created — registered the moment it exists. */
const applicationIds: number[] = [];

const confirmedEvents: EventMap['payment.confirmed'][] = [];
let unsubscribe: (() => void) | null = null;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Poll until `check` passes — fire-and-forget handlers finish out of band. */
async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  // 20 s: seven integration suites share one PostgreSQL container, so the
  // outbox/fan-out handlers occasionally queue behind heavy parallel load
  // (10 s proved borderline when the full battery runs concurrently — the
  // handler itself is unchanged, only the wait tolerance was widened).
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function historyRows(appId: number): Promise<
  Array<{ action: string; from_status: string | null; to_status: string; actor_id: number | null }>
> {
  const { rows } = await query<{
    action: string;
    from_status: string | null;
    to_status: string;
    actor_id: number | null;
  }>(
    `SELECT action, from_status, to_status, actor_id
       FROM application_status_history
      WHERE application_id = $1
      ORDER BY id`,
    [appId],
  );
  return rows;
}

async function appStatus(appId: number): Promise<string> {
  const { rows } = await query<{ status: string }>(
    'SELECT status FROM applications WHERE id = $1',
    [appId],
  );
  return rows[0].status;
}

async function paymentCount(appId: number): Promise<number> {
  const { rows } = await query<{ count: string }>(
    'SELECT count(*) AS count FROM payments WHERE application_id = $1',
    [appId],
  );
  return Number(rows[0].count);
}

async function notificationRows(
  appId: number,
  userId: number,
  type: string,
): Promise<Array<{ message: string; dedup_key: string }>> {
  const { rows } = await query<{ message: string; dedup_key: string }>(
    `SELECT message, dedup_key FROM notifications
      WHERE application_id = $1 AND user_id = $2 AND type = $3`,
    [appId, userId, type],
  );
  return rows;
}

/** Create a draft through the real API and track it for cleanup. */
async function createApplication(label: string): Promise<number> {
  const created = await request(app)
    .post('/api/applications')
    .set(bearer(studentToken))
    .send({ program_name: PROGRAM });
  expect(created.status).toBe(201);
  validateJsonResponse('/api/applications', 'post', 201, created.body);
  const id = created.body.application.id as number;
  applicationIds.push(id);
  // Stage 1 gate: required documents for the submits in every journey.
  await seedRequiredDocuments(id, studentId as number);
  return id;
}

beforeAll(async () => {
  // 1. Registrar: inserted directly (the register endpoint only creates
  //    students); synthetic bcrypt hash, no project credentials involved.
  const hash = await bcrypt.hash(PASSWORD, 4);
  const registrar = await query<{ id: number }>(
    `INSERT INTO users (email, password_hash, full_name, role)
     VALUES ($1, $2, $3, 'registrar')
     RETURNING id`,
    [registrarEmail, hash, 'ITest Flow Registrar'],
  );
  registrarId = registrar.rows[0].id;

  // 2. Student through the actual API; real logins for both roles.
  const register = await request(app)
    .post('/api/auth/register')
    .send({ email: studentEmail, password: PASSWORD, name: 'ITest Flow Student' });
  expect(register.status).toBe(201);
  validateJsonResponse('/api/auth/register', 'post', 201, register.body);
  studentId = register.body.user.id;
  // Stage 1 gate: complete profile required before any journey submits.
  await completeStudentProfile(studentId as number);

  const studentLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: studentEmail, password: PASSWORD });
  expect(studentLogin.status).toBe(200);
  validateJsonResponse('/api/auth/login', 'post', 200, studentLogin.body);
  studentToken = studentLogin.body.token;

  const registrarLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: registrarEmail, password: PASSWORD });
  expect(registrarLogin.status).toBe(200);
  registrarToken = registrarLogin.body.token;

  // 3. Capture this run's payment.confirmed events (other suites publish
  //    too — assertions always filter by applicationId).
  unsubscribe = eventBus.subscribe('payment.confirmed', (payload) => {
    confirmedEvents.push(payload);
  });

  // 4. Chapa Test Mode boundary: hosted checkout opens with a fixed URL;
  //    verify answers SUCCESS for whatever reference it is asked about
  //    (amount/currency mirror the configured fee — a mismatch would 409).
  mockInitializeHosted.mockResolvedValue({
    checkoutUrl: 'https://checkout.chapa.test/itest-flow-session',
    reference: 'chapa-ref-flow',
  });
  mockVerifyPayment.mockImplementation(async (merchantReference) => ({
    status: 'SUCCESS',
    rawStatus: 'SUCCESS',
    amountMinor: Math.round(config.paymentFeeAmount * 100),
    currency: config.paymentFeeCurrency,
    merchantReference,
    processorReference: `CHAPA-TX-flow-${merchantReference}`,
    checkoutUrl: null,
  }));
});

afterAll(async () => {
  // Always unsubscribe and remove ONLY the rows this run created — even if
  // a test failed halfway through setup. FK-safe order: notifications
  // (user_id CASCADE / application_id SET NULL) first, then payments
  // (application_id RESTRICT; outbox + recovery issues cascade with the
  // payment), then applications (history cascades), users last.
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  confirmedEvents.length = 0;
  try {
    // Journey D ends on a submit whose registrar fan-out is fire-and-forget
    // — settle briefly so those rows exist BEFORE the purge below.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const userIds = [studentId, registrarId].filter(
      (value): value is number => value !== null,
    );
    if (applicationIds.length > 0) {
      await query('DELETE FROM notifications WHERE application_id = ANY($1::bigint[])', [
        applicationIds,
      ]);
      await query('DELETE FROM payments WHERE application_id = ANY($1::bigint[])', [
        applicationIds,
      ]);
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

  test('journey A: submit → approve → hosted checkout → Chapa verify → registered, with history, payments and notifications', async () => {
  expect(studentId).not.toBeNull();
  expect(registrarId).not.toBeNull();
  const appId = await createApplication('A');

  // --- contract: caller identity ---
  const me = await request(app)
    .get('/api/auth/me')
    .set(bearer(studentToken))
    .expect(200);
  validateJsonResponse('/api/auth/me', 'get', 200, me.body);
  expect(me.body.user.id).toBe(studentId);

  // --- submit: draft → submitted + fan-out notifications ---
  const submitted = await request(app)
    .post(`/api/applications/${appId}/submit`)
    .set(bearer(studentToken))
    .expect(200);
  validateJsonResponse('/api/applications/{id}/submit', 'post', 200, submitted.body);
  expect(submitted.body.application.status).toBe('submitted');

  await waitFor(
    async () => (await notificationRows(appId, studentId as number, 'application.submitted')).length === 1,
    'student application.submitted notification',
  );
  await waitFor(
    async () => (await notificationRows(appId, registrarId as number, 'application.submitted')).length === 1,
    'registrar application.submitted fan-out',
  );
  expect((await notificationRows(appId, studentId as number, 'application.submitted'))[0]).toMatchObject({
    message: 'Application submitted for review',
    dedup_key: `application.submitted:${appId}:student`,
  });
  expect((await notificationRows(appId, registrarId as number, 'application.submitted'))[0]).toMatchObject({
    message: 'New application awaiting review',
    dedup_key: `application.submitted:${appId}:registrar:${registrarId}`,
  });

  // --- approve: submitted → approved + student decision notification ---
  const approved = await request(app)
    .post(`/api/applications/${appId}/review`)
    .set(bearer(registrarToken))
    .send({ decision: 'approve', comment: 'journey A approve' })
    .expect(200);
  validateJsonResponse('/api/applications/{id}/review', 'post', 200, approved.body);
  expect(approved.body.application.status).toBe('approved');

  await waitFor(
    async () => (await notificationRows(appId, studentId as number, 'review.decided')).length === 1,
    'student review.decided (approve) notification',
  );
  expect((await notificationRows(appId, studentId as number, 'review.decided'))[0].message).toBe(
    'Application approved: journey A approve',
  );

  // --- initiate: approved → payment_pending, hosted checkout opened ---
  const initiated = await request(app)
    .post(`/api/applications/${appId}/payments`)
    .set(bearer(studentToken))
    .send({})
    .expect(201);
  validateJsonResponse('/api/applications/{applicationId}/payments', 'post', 201, initiated.body);
  const payment = initiated.body.payment;
  expect(payment).toMatchObject({
    applicationId: appId,
    status: 'pending',
    amount: config.paymentFeeAmount,
    currency: config.paymentFeeCurrency,
    txId: null, // no provider transaction until verify confirms it
    checkoutUrl: 'https://checkout.chapa.test/itest-flow-session',
    confirmedAt: null,
  });
  expect(initiated.body.application.status).toBe('payment_pending');
  const paymentId = payment.id as number;

  // --- payment list (owner view) + server-configured fee ---
  const listed = await request(app)
    .get(`/api/applications/${appId}/payments`)
    .set(bearer(studentToken))
    .expect(200);
  validateJsonResponse('/api/applications/{applicationId}/payments', 'get', 200, listed.body);
  expect(listed.body.payments).toHaveLength(1);
  expect(listed.body.payments[0].id).toBe(paymentId);
  expect(listed.body.fee).toEqual({
    amount: config.paymentFeeAmount,
    currency: config.paymentFeeCurrency,
  });

  // --- Chapa verify SUCCESS: payment_pending → registered ---
  const confirmed = await request(app)
    .post(`/api/payments/${paymentId}/verify`)
    .set(bearer(studentToken))
    .send({})
    .expect(200);
  validateJsonResponse('/api/payments/{paymentId}/verify', 'post', 200, confirmed.body);
  expect(confirmed.body).toMatchObject({
    providerStatus: 'SUCCESS',
    changed: true,
  });
  expect(confirmed.body.payment).toMatchObject({
    id: paymentId,
    status: 'confirmed',
    txId: `CHAPA-TX-flow-scd${appId}-${paymentId}`,
    confirmedAt: expect.any(String),
    checkoutUrl: null, // only meaningful while pending
  });
  expect(confirmed.body.application.status).toBe('registered');

  // Exactly one payment.confirmed event for THIS application (other suites
  // publish their own — always filter by applicationId).
  const mine = confirmedEvents.filter((event) => event.applicationId === appId);
  expect(mine).toHaveLength(1);
  expect(mine[0]).toMatchObject({
    userId: studentId,
    paymentId,
    amount: config.paymentFeeAmount,
    txId: `CHAPA-TX-flow-scd${appId}-${paymentId}`,
  });

  // payment.confirmed notification lands inside the verify request (outbox
  // dispatch is awaited) — poll anyway for robustness.
  await waitFor(
    async () => (await notificationRows(appId, studentId as number, 'payment.confirmed')).length === 1,
    'student payment.confirmed notification',
  );
  expect((await notificationRows(appId, studentId as number, 'payment.confirmed'))[0].message).toBe(
    'Payment confirmed — registration complete',
  );

  // --- full status history: exactly five rows, correct actions + actors ---
  const rows = await historyRows(appId);
  expect(rows).toHaveLength(5);
  expect(rows.map((row) => row.action)).toEqual([
    'create',
    'submit',
    'approve',
    'payment_initiated',
    'payment_confirmed',
  ]);
  expect(rows.map((row) => row.to_status)).toEqual([
    'draft',
    'submitted',
    'approved',
    'payment_pending',
    'registered',
  ]);
  // create/submit by the student, decision by the registrar, both payment
  // transitions by the student (payments service passes the owner id).
  expect(rows.map((row) => row.actor_id)).toEqual([
    studentId,
    studentId,
    registrarId,
    studentId,
    studentId,
  ]);

  // --- history endpoint (contract) ---
  const history = await request(app)
    .get(`/api/applications/${appId}/history`)
    .set(bearer(studentToken))
    .expect(200);
  validateJsonResponse('/api/applications/{id}/history', 'get', 200, history.body);
  expect(history.body.history).toHaveLength(5);

  // --- notifications endpoint (contract): student feed of this journey ---
  const feed = await request(app)
    .get('/api/notifications')
    .set(bearer(studentToken))
    .expect(200);
  validateJsonResponse('/api/notifications', 'get', 200, feed.body);
  const journeyTypes = feed.body.notifications
    .filter((row: { applicationId: number }) => row.applicationId === appId)
    .map((row: { type: string }) => row.type);
  expect(journeyTypes).toEqual(
    expect.arrayContaining(['application.submitted', 'review.decided', 'payment.confirmed']),
  );

  const unread = await request(app)
    .get('/api/notifications/unread-count')
    .set(bearer(studentToken))
    .expect(200);
  validateJsonResponse('/api/notifications/unread-count', 'get', 200, unread.body);
  expect(unread.body.count).toBe(feed.body.notifications.length);
});

test('journey B: rejection is final — later operations 409 with no side effects', async () => {
  expect(studentId).not.toBeNull();
  expect(registrarId).not.toBeNull();
  const appId = await createApplication('B');

  await request(app)
    .post(`/api/applications/${appId}/submit`)
    .set(bearer(studentToken))
    .expect(200);

  const rejected = await request(app)
    .post(`/api/applications/${appId}/review`)
    .set(bearer(registrarToken))
    .send({ decision: 'reject', comment: 'journey B reject' })
    .expect(200);
  validateJsonResponse('/api/applications/{id}/review', 'post', 200, rejected.body);
  expect(rejected.body.application.status).toBe('rejected');

  await waitFor(
    async () => (await notificationRows(appId, studentId as number, 'review.decided')).length === 1,
    'student review.decided (reject) notification',
  );
  expect((await notificationRows(appId, studentId as number, 'review.decided'))[0].message).toBe(
    'Application rejected: journey B reject',
  );

  const historyBefore = await historyRows(appId);
  expect(historyBefore).toHaveLength(3); // create + submit + reject
  expect(await paymentCount(appId)).toBe(0);

  // Every invalid follow-up operation is rejected with 409 …
  const submitAgain = await request(app)
    .post(`/api/applications/${appId}/submit`)
    .set(bearer(studentToken))
    .expect(409);
  validateJsonResponse('/api/applications/{id}/submit', 'post', 409, submitAgain.body);

  const resubmit = await request(app)
    .post(`/api/applications/${appId}/resubmit`)
    .set(bearer(studentToken))
    .expect(409);
  validateJsonResponse('/api/applications/{id}/resubmit', 'post', 409, resubmit.body);

  const reviewAgain = await request(app)
    .post(`/api/applications/${appId}/review`)
    .set(bearer(registrarToken))
    .send({ decision: 'approve' })
    .expect(409);
  validateJsonResponse('/api/applications/{id}/review', 'post', 409, reviewAgain.body);

  const payAttempt = await request(app)
    .post(`/api/applications/${appId}/payments`)
    .set(bearer(studentToken))
    .send({})
    .expect(409);
  validateJsonResponse('/api/applications/{applicationId}/payments', 'post', 409, payAttempt.body);

  // … and leave absolutely no side effects behind.
  expect(await appStatus(appId)).toBe('rejected');
  expect(await paymentCount(appId)).toBe(0);
  const historyAfter = await historyRows(appId);
  expect(historyAfter).toHaveLength(3);
  expect(historyAfter.map((row) => row.action)).toEqual(['create', 'submit', 'reject']);
  expect(historyAfter.map((row) => row.to_status)).toEqual(['draft', 'submitted', 'rejected']);
});

test('journey C: return → edit → resubmit — submitted again, resubmit history, both roles notified', async () => {
  expect(studentId).not.toBeNull();
  expect(registrarId).not.toBeNull();
  const appId = await createApplication('C');

  await request(app)
    .post(`/api/applications/${appId}/submit`)
    .set(bearer(studentToken))
    .expect(200);

  const returned = await request(app)
    .post(`/api/applications/${appId}/review`)
    .set(bearer(registrarToken))
    .send({ decision: 'return', comment: 'journey C adjust' })
    .expect(200);
  validateJsonResponse('/api/applications/{id}/review', 'post', 200, returned.body);
  expect(returned.body.application.status).toBe('needs_adjustment');

  await waitFor(
    async () => (await notificationRows(appId, studentId as number, 'review.decided')).length === 1,
    'student review.decided (return) notification',
  );
  expect((await notificationRows(appId, studentId as number, 'review.decided'))[0].message).toBe(
    'Application returned for adjustment: journey C adjust',
  );

  // --- edit while needs_adjustment (only program_name is writable) ---
  const adjustedName = ADJUSTED_PROGRAM;
  const patched = await request(app)
    .patch(`/api/applications/${appId}`)
    .set(bearer(studentToken))
    .send({ program_name: adjustedName })
    .expect(200);
  validateJsonResponse('/api/applications/{id}', 'patch', 200, patched.body);
  expect(patched.body.application.program_name).toBe(adjustedName);
  expect(patched.body.application.status).toBe('needs_adjustment');

  // --- resubmit: needs_adjustment → submitted (never status "resubmitted") ---
  const resubmitted = await request(app)
    .post(`/api/applications/${appId}/resubmit`)
    .set(bearer(studentToken))
    .expect(200);
  validateJsonResponse('/api/applications/{id}/resubmit', 'post', 200, resubmitted.body);
  expect(resubmitted.body.application.status).toBe('submitted');
  expect(await appStatus(appId)).toBe('submitted');

  // --- student AND registrar both receive the resubmission fan-out ---
  await waitFor(
    async () => (await notificationRows(appId, studentId as number, 'application.resubmitted')).length === 1,
    'student application.resubmitted notification',
  );
  await waitFor(
    async () => (await notificationRows(appId, registrarId as number, 'application.resubmitted')).length === 1,
    'registrar application.resubmitted fan-out',
  );
  expect(
    (await notificationRows(appId, studentId as number, 'application.resubmitted'))[0],
  ).toMatchObject({
    message: 'Application resubmitted',
    dedup_key: `application.resubmitted:${appId}:student`,
  });
  expect(
    (await notificationRows(appId, registrarId as number, 'application.resubmitted'))[0],
  ).toMatchObject({
    message: 'Adjusted application resubmitted',
    dedup_key: `application.resubmitted:${appId}:registrar:${registrarId}`,
  });

  // --- history records the resubmit ACTION (not a persistent status) ---
  const rows = await historyRows(appId);
  expect(rows).toHaveLength(4);
  expect(rows.map((row) => row.action)).toEqual(['create', 'submit', 'return', 'resubmit']);
  expect(rows.map((row) => row.to_status)).toEqual([
    'draft',
    'submitted',
    'needs_adjustment',
    'submitted',
  ]);
  expect(rows[3].actor_id).toBe(studentId);
});

test('journey D: payment on draft or submitted application → 409, no payment rows, history untouched', async () => {
  expect(studentId).not.toBeNull();

  // --- draft application ---
  const draftId = await createApplication('D-draft');
  const draftBefore = await historyRows(draftId);

  const onDraft = await request(app)
    .post(`/api/applications/${draftId}/payments`)
    .set(bearer(studentToken))
    .send({})
    .expect(409);
  validateJsonResponse('/api/applications/{applicationId}/payments', 'post', 409, onDraft.body);
  expect(onDraft.body.error).toMatch(/Only approved applications/);

  expect(await appStatus(draftId)).toBe('draft');
  expect(await paymentCount(draftId)).toBe(0);
  expect(await historyRows(draftId)).toEqual(draftBefore); // still just 'create'

  // --- submitted application ---
  const submittedId = await createApplication('D-submitted');
  await request(app)
    .post(`/api/applications/${submittedId}/submit`)
    .set(bearer(studentToken))
    .expect(200);
  const submittedBefore = await historyRows(submittedId);

  const onSubmitted = await request(app)
    .post(`/api/applications/${submittedId}/payments`)
    .set(bearer(studentToken))
    .send({})
    .expect(409);
  validateJsonResponse('/api/applications/{applicationId}/payments', 'post', 409, onSubmitted.body);
  expect(onSubmitted.body.error).toMatch(/Only approved applications/);

  expect(await appStatus(submittedId)).toBe('submitted');
  expect(await paymentCount(submittedId)).toBe(0);
  expect(await historyRows(submittedId)).toEqual(submittedBefore); // create + submit only
});
