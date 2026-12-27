/**
 * Payment Adapter — PostgreSQL concurrency integration verification.
 *
 * Verifies the REAL database guarantees end to end through the actual HTTP
 * endpoints, real repositories (conditional UPDATE + transactions), the real
 * Application Management state machine and the real EventBus. Only the
 * Chapa HTTP boundary is mocked (hosted-checkout + verify) so the suite
 * never leaves the process; everything else is real:
 *
 *   1. concurrent payment initiation → the partial unique index
 *      `uq_payments_one_pending` admits exactly one pending row;
 *   2. concurrent verifications → the conditional
 *      `UPDATE … WHERE status = 'pending'` admits exactly one winner, one
 *      application transition and one `payment.confirmed` event.
 *
 * Prerequisite: the local PostgreSQL container must be running
 * (`docker compose up -d db` from the repo root, migrations applied with
 * `npm run migrate --prefix backend`).
 * NOT part of `npm test`; run it with:
 *
 *   npm run test:integration --prefix backend
 *
 * Data policy: creates uniquely identified synthetic rows only (registrar,
 * student, application, payments) and deletes exactly those rows afterwards —
 * existing project data is never modified or deleted.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';

// Chapa network boundary: real classes/errors, mocked HTTP (the setupEnv
// fixture additionally pins CHAPA_BASE_URL to a non-routable host).
jest.mock('../src/components/payments/chapa', () => {
  const actual = jest.requireActual('../src/components/payments/chapa');
  return {
    ...actual,
    initializeHosted: jest.fn(),
    verifyPayment: jest.fn(),
  };
});

import { createApp } from '../src/app';
import { eventBus } from '../src/core/eventBus';
import { query, closePool } from '../src/core/db';
import * as chapa from '../src/components/payments/chapa';
import { completeStudentProfile, seedRequiredDocuments } from './onboarding-fixtures';

const app = createApp();
const mockInitializeHosted = chapa.initializeHosted as jest.MockedFunction<
  typeof chapa.initializeHosted
>;
const mockVerifyPayment = chapa.verifyPayment as jest.MockedFunction<typeof chapa.verifyPayment>;

// Unique per run so every created row can be identified and removed safely.
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const studentEmail = `itestpay-student-${runId}@test.local`;
const registrarEmail = `itestpay-registrar-${runId}@test.local`;
const PASSWORD = 'Itestpay-concurrency-pw-2026'; // synthetic, test-only

let studentId: number | null = null;
let registrarId: number | null = null;
let applicationId: number | null = null;
let paymentId: number | null = null;
let studentToken = '';
let registrarToken = '';
let historyBeforeInitiation = 0;
let historyBeforeConfirmation = 0;

type ConfirmedPayload = {
  applicationId: number;
  userId: number;
  paymentId: number;
  amount: number;
  txId: string;
  confirmedAt: string;
};

const events: ConfirmedPayload[] = [];
let unsubscribe: (() => void) | null = null;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function historyRows(): Promise<
  Array<{ action: string; from_status: string; to_status: string; actor_id: number }>
> {
  const { rows } = await query<{
    action: string;
    from_status: string;
    to_status: string;
    actor_id: number;
  }>(
    `SELECT action, from_status, to_status, actor_id
       FROM application_status_history
      WHERE application_id = $1
      ORDER BY id`,
    [applicationId as number],
  );
  return rows;
}

beforeAll(async () => {
  // 1. Registrar: inserted directly with a unique email because the public
  //    register endpoint only creates students. Synthetic bcrypt hash — no
  //    project credentials are used or reused.
  const hash = await bcrypt.hash(PASSWORD, 4);
  const registrar = await query<{ id: number }>(
    `INSERT INTO users (email, password_hash, full_name, role)
     VALUES ($1, $2, $3, 'registrar')
     RETURNING id`,
    [registrarEmail, hash, 'ITestPay Registrar'],
  );
  registrarId = registrar.rows[0].id;

  // 2. Student + application through the actual API, both roles login.
  const register = await request(app)
    .post('/api/auth/register')
    .send({ email: studentEmail, password: PASSWORD, name: 'ITestPay Student' });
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

  // 3. Fresh application: create → submit → registrar approve (real routes),
  //    ending in `approved` so payment initiation is allowed.
  const created = await request(app)
    .post('/api/applications')
    .set(bearer(studentToken))
    .send({ program_name: 'Software Engineering' }); // Stage 1 catalogue
  expect(created.status).toBe(201);
  applicationId = created.body.application.id;
  await seedRequiredDocuments(applicationId as number, studentId as number);

  const submitted = await request(app)
    .post(`/api/applications/${applicationId}/submit`)
    .set(bearer(studentToken));
  expect(submitted.status).toBe(200);

  const approved = await request(app)
    .post(`/api/applications/${applicationId}/review`)
    .set(bearer(registrarToken))
    .send({ decision: 'approve', comment: 'integration: approve' });
  expect(approved.status).toBe(200);
  expect(approved.body.application.status).toBe('approved');

  historyBeforeInitiation = (await historyRows()).length; // create + submit + approve

  unsubscribe = eventBus.subscribe('payment.confirmed', (payload) => {
    events.push(payload);
  });

  // Chapa Test Mode boundary defaults: hosted checkout opens with a fixed
  // URL; verify answers SUCCESS for whatever reference it is asked about
  // (amount/currency mirror the configured fee — a mismatch would 409).
  mockInitializeHosted.mockResolvedValue({
    checkoutUrl: 'https://checkout.chapa.test/itest-concurrency-session',
    reference: 'chapa-ref-conc',
  });
  mockVerifyPayment.mockImplementation(async (merchantReference) => ({
    status: 'SUCCESS',
    rawStatus: 'SUCCESS',
    amountMinor: 500000,
    currency: 'ETB',
    merchantReference,
    processorReference: `CHAPA-TX-conc-${merchantReference}`,
    checkoutUrl: null,
  }));
});

afterAll(async () => {
  // Always unsubscribe and remove ONLY the rows this run created — even if
  // a test failed halfway through setup. payments.application_id is
  // ON DELETE RESTRICT, so payments are deleted before their application;
  // history cascades with the application; users go last.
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
      await query('DELETE FROM payments WHERE application_id = $1', [applicationId]);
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

test('concurrent initiation: partial unique index allows exactly one pending payment', async () => {
  expect(applicationId).not.toBeNull();
  const appId = applicationId as number;

  const [first, second] = await Promise.all([
    request(app)
      .post(`/api/applications/${appId}/payments`)
      .set(bearer(studentToken))
      .send({}),
    request(app)
      .post(`/api/applications/${appId}/payments`)
      .set(bearer(studentToken))
      .send({}),
  ]);

  // Exactly one 201 and one 409 (loser: unique index or status gate).
  expect([first.status, second.status].sort((a, b) => a - b)).toEqual([201, 409]);

  // Exactly one pending payment row, opened with the configured synthetic
  // fee (never client-supplied) and a hosted-checkout URL. tx_id stays
  // NULL until verification confirms it — no provider reference yet.
  const payments = await query<{
    id: number;
    status: string;
    amount: string;
    currency: string;
    tx_id: string | null;
    checkout_url: string | null;
  }>(
    `SELECT id, status, amount, currency, tx_id, checkout_url
       FROM payments WHERE application_id = $1 ORDER BY id`,
    [appId],
  );
  expect(payments.rows).toHaveLength(1);
  paymentId = payments.rows[0].id;
  expect(payments.rows[0].status).toBe('pending');
  expect(Number(payments.rows[0].amount)).toBe(5000); // default synthetic demo fee
  expect(payments.rows[0].currency).toBe('ETB');
  expect(payments.rows[0].tx_id).toBeNull();
  expect(payments.rows[0].checkout_url).toMatch(/^https?:\/\//);

  // Exactly one status transition to payment_pending and no event yet.
  expect((await historyRows()).length).toBe(historyBeforeInitiation + 1);
  const transition = (await historyRows())[historyBeforeInitiation];
  expect(transition).toMatchObject({
    from_status: 'approved',
    to_status: 'payment_pending',
    action: 'payment_initiated',
    actor_id: studentId,
  });

  const appRow = await query<{ status: string }>(
    'SELECT status FROM applications WHERE id = $1',
    [appId],
  );
  expect(appRow.rows[0].status).toBe('payment_pending');
  expect(events).toHaveLength(0);
});

test('concurrent verification: one 200, one 409, one transition, one event', async () => {
  expect(applicationId).not.toBeNull();
  expect(paymentId).not.toBeNull();
  const appId = applicationId as number;
  const payId = paymentId as number;
  historyBeforeConfirmation = (await historyRows()).length; // + payment_initiated

  // Determinism gate: hold every verify call until BOTH requests have
  // arrived, so both read the payment as `pending` before either claims
  // the lease — the real conditional UPDATE then decides [200, 409]
  // instead of the outcome depending on HTTP timing ([200, 200] would be
  // possible without the gate if the second request arrived too late).
  let arrived = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  mockVerifyPayment.mockImplementation(async (merchantReference) => {
    arrived += 1;
    if (arrived === 2) release();
    await Promise.race([gate, new Promise((r) => setTimeout(r, 10000).unref())]);
    return {
      status: 'SUCCESS',
      rawStatus: 'SUCCESS',
      amountMinor: 500000,
      currency: 'ETB',
      merchantReference,
      processorReference: `CHAPA-TX-conc-${merchantReference}`,
      checkoutUrl: null,
    };
  });

  const [first, second] = await Promise.all([
    request(app)
      .post(`/api/payments/${payId}/verify`)
      .set(bearer(studentToken))
      .send({}),
    request(app)
      .post(`/api/payments/${payId}/verify`)
      .set(bearer(studentToken))
      .send({}),
  ]);

  // Exactly one winner (200) and one loser (409) — real conditional UPDATE.
  expect([first.status, second.status].sort((a, b) => a - b)).toEqual([200, 409]);

  // Application ended registered — exactly ONE new transition.
  const appRow = await query<{ status: string }>(
    'SELECT status FROM applications WHERE id = $1',
    [appId],
  );
  expect(appRow.rows[0].status).toBe('registered');
  const rows = await historyRows();
  expect(rows.length).toBe(historyBeforeConfirmation + 1);
  expect(rows[rows.length - 1]).toMatchObject({
    from_status: 'payment_pending',
    to_status: 'registered',
    action: 'payment_confirmed',
    actor_id: studentId,
  });

  // Payment row: confirmed exactly once, confirmed_at stamped.
  const payRow = await query<{ status: string; confirmed_at: Date | null }>(
    'SELECT status, confirmed_at FROM payments WHERE id = $1',
    [payId],
  );
  expect(payRow.rows[0].status).toBe('confirmed');
  expect(payRow.rows[0].confirmed_at).not.toBeNull();

  // Exactly one payment.confirmed event matching the winner (txId is the
  // processor reference returned by the mocked Chapa verify).
  expect(events).toHaveLength(1);
  expect(events[0]).toEqual({
    applicationId: appId,
    userId: studentId,
    paymentId: payId,
    amount: 5000,
    txId: expect.stringMatching(/^CHAPA-TX-conc-/),
    confirmedAt: expect.any(String),
  });
});
