/**
 * Payment Adapter — crash recovery + transactional outbox integration
 * verification (real PostgreSQL, real repositories, real Application
 * Management state machine, real EventBus). Only the Chapa HTTP boundary
 * is mocked (hosted-checkout + verify) so the suite never leaves the
 * process; everything else is real.
 *
 * Scenarios (reliability design checklist):
 *   1. crash recovery for confirmed / failed / cancelled payments
 *      (+ idempotency: a second sweep changes nothing)
 *   2. unexpected application status → recovery issue row (never discarded)
 *   3. two workers cannot claim the same payment (fencing-token lease)
 *   4. an expired lease can be reclaimed by a new worker
 *   5. a stale worker (old token) can never revert a newer state
 *   6. no outbox delivery before application synchronization
 *   7. no delivery with zero subscribers (row stays queued)
 *   8. a failed async subscriber → retried, then delivered (ack rules)
 *   9. ack marks delivered; crash-after-ack → redelivery (at-least-once)
 *  10. full HTTP flow: initiate → Chapa verify SUCCESS → queued → delivered
 *  11. lazy crash recovery through the HTTP verify / initiate retry paths
 *
 * Prerequisite: the local PostgreSQL container must be running
 * (`docker compose up -d db` from the repo root, migrations applied with
 * `npm run migrate --prefix backend`).
 * NOT part of `npm test`; run it with:
 *
 *   npm run test:integration --prefix backend
 *
 * Data policy: creates uniquely identified synthetic rows only (registrar,
 * student, applications, payments) and deletes exactly those rows afterwards
 * — existing project data is never modified or deleted.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';

// Task 8 opt-out: Notification subscribes inside createApp(). This suite
// asserts ZERO-subscriber outbox semantics (tests 7–9: "no subscribers yet",
// ack 0/1) — disable the notification wiring so those assertions keep their
// meaning. Notification behavior itself is covered by integration/
// notification.test.ts.
jest.mock('../src/components/notifications', () => ({
  notificationsRouter: require('express').Router(),
  subscribeNotificationHandlers: jest.fn(() => () => {}),
}));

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
import * as repository from '../src/components/payments/repository';
import * as applications from '../src/components/applications';
import * as chapa from '../src/components/payments/chapa';
import { dispatchOutbox, recoverPayments } from '../src/components/payments/recovery';
import { completeStudentProfile, seedRequiredDocuments } from './onboarding-fixtures';

const app = createApp();
const mockInitializeHosted = chapa.initializeHosted as jest.MockedFunction<
  typeof chapa.initializeHosted
>;
const mockVerifyPayment = chapa.verifyPayment as jest.MockedFunction<typeof chapa.verifyPayment>;

// Unique per run so every created row can be identified and removed safely.
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const studentEmail = `itestrec-student-${runId}@test.local`;
const registrarEmail = `itestrec-registrar-${runId}@test.local`;
const PASSWORD = 'Itestrec-pw-2026'; // synthetic, test-only

// Stage 1 gate: submits need a verified-catalogue program name.
const PROGRAM = 'Architecture';

let studentId: number | null = null;
let registrarId: number | null = null;
let studentToken = '';
let registrarToken = '';
const applicationIds: number[] = [];

type ConfirmedPayload = {
  applicationId: number;
  userId: number;
  paymentId: number;
  amount: number;
  txId: string;
  confirmedAt: string;
};

const events: ConfirmedPayload[] = [];
/** All subscriptions taken by tests — cleaned up in afterAll. */
const subscriptions: Array<() => void> = [];

/** Subscribe a test handler; returns its unsubscribe (also registry-tracked). */
function subscribeConfirmed(handler: (payload: ConfirmedPayload) => void): () => void {
  const unsubscribe = eventBus.subscribe('payment.confirmed', handler);
  subscriptions.push(unsubscribe);
  return unsubscribe;
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

// ---------------------------------------------------------------------------
// Helpers (all SQL touches ONLY rows this run created)
// ---------------------------------------------------------------------------

async function appStatus(id: number): Promise<string> {
  const { rows } = await query<{ status: string }>(
    'SELECT status FROM applications WHERE id = $1',
    [id],
  );
  return rows[0].status;
}

async function paymentState(id: number): Promise<{
  status: string;
  app_synced_at: Date | null;
  recovery_token: string | null;
}> {
  const { rows } = await query<{
    status: string;
    app_synced_at: Date | null;
    recovery_token: string | null;
  }>('SELECT status, app_synced_at, recovery_token FROM payments WHERE id = $1', [id]);
  return rows[0];
}

async function historyCount(applicationId: number): Promise<number> {
  const { rows } = await query<{ count: string }>(
    'SELECT count(*)::text AS count FROM application_status_history WHERE application_id = $1',
    [applicationId],
  );
  return Number(rows[0].count);
}

async function historyRows(applicationId: number): Promise<
  Array<{ from_status: string; to_status: string; action: string; actor_id: number }>
> {
  const { rows } = await query<{
    from_status: string;
    to_status: string;
    action: string;
    actor_id: number;
  }>(
    `SELECT from_status, to_status, action, actor_id
       FROM application_status_history
      WHERE application_id = $1
      ORDER BY id`,
    [applicationId],
  );
  return rows;
}

async function outboxRow(paymentId: number): Promise<{
  delivered_at: Date | null;
  attempts: number;
  last_error: string | null;
} | null> {
  const { rows } = await query<{
    delivered_at: Date | null;
    attempts: number;
    last_error: string | null;
  }>('SELECT delivered_at, attempts, last_error FROM payment_outbox WHERE payment_id = $1', [
    paymentId,
  ]);
  return rows[0] ?? null;
}

async function issueCount(paymentId: number): Promise<number> {
  const { rows } = await query<{ count: string }>(
    'SELECT count(*)::text AS count FROM payment_recovery_issues WHERE payment_id = $1',
    [paymentId],
  );
  return Number(rows[0].count);
}

/** Make a queued outbox row due again (simulate elapsed retry backoff). */
async function makeDue(paymentId: number): Promise<void> {
  await query('UPDATE payment_outbox SET next_attempt_at = now() WHERE payment_id = $1', [
    paymentId,
  ]);
}

/** Create an approved application through the real API (3 HTTP calls). */
async function createApprovedApplication(label: string): Promise<number> {
  const created = await request(app)
    .post('/api/applications')
    .set(bearer(studentToken))
    .send({ program_name: PROGRAM });
  expect(created.status).toBe(201);
  const id: number = created.body.application.id;
  applicationIds.push(id);
  await seedRequiredDocuments(id, studentId as number);

  const submitted = await request(app)
    .post(`/api/applications/${id}/submit`)
    .set(bearer(studentToken));
  expect(submitted.status).toBe(200);

  const approved = await request(app)
    .post(`/api/applications/${id}/review`)
    .set(bearer(registrarToken))
    .send({ decision: 'approve', comment: 'itestrec approve' });
  expect(approved.status).toBe(200);
  expect(approved.body.application.status).toBe('approved');
  return id;
}

/**
 * Simulate the Task 7 crash window: the application sits in
 * `payment_pending` (initiation transition done) and a payment row already
 * holds its FINAL status, but nothing was synchronized (app_synced_at NULL).
 */
async function seedCrashState(
  applicationId: number,
  paymentStatus: 'confirmed' | 'failed' | 'cancelled',
): Promise<number> {
  await query(
    `UPDATE applications SET status = 'payment_pending', updated_at = now() WHERE id = $1`,
    [applicationId],
  );
  const { rows } = await query<{ id: number }>(
    `INSERT INTO payments (application_id, amount, currency, status, tx_id)
     VALUES ($1, 5000, 'ETB', $2::payment_status, $3)
     RETURNING id`,
    [applicationId, paymentStatus, `MOCK-TX-rec-${runId}-${randomUUID().slice(0, 8)}`],
  );
  return rows[0].id;
}

async function initiatePayment(applicationId: number): Promise<number> {
  const res = await request(app)
    .post(`/api/applications/${applicationId}/payments`)
    .set(bearer(studentToken))
    .send({});
  expect(res.status).toBe(201);
  return res.body.payment.id as number;
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeAll(async () => {
  // 1. Registrar: inserted directly with a unique email because the public
  //    register endpoint only creates students. Synthetic bcrypt hash.
  const hash = await bcrypt.hash(PASSWORD, 4);
  const registrar = await query<{ id: number }>(
    `INSERT INTO users (email, password_hash, full_name, role)
     VALUES ($1, $2, $3, 'registrar')
     RETURNING id`,
    [registrarEmail, hash, 'ITestRec Registrar'],
  );
  registrarId = registrar.rows[0].id;

  // 2. Student + login through the actual API; registrar login too.
  const register = await request(app)
    .post('/api/auth/register')
    .send({ email: studentEmail, password: PASSWORD, name: 'ITestRec Student' });
  expect(register.status).toBe(201);
  studentId = register.body.user.id;
  // Stage 1 gate: complete profile required before any submit below.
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

  // Chapa Test Mode boundary defaults: hosted checkout opens with a fixed
  // URL; verify answers SUCCESS for whatever reference it is asked about
  // (amount/currency mirror the configured fee — a mismatch would 409).
  mockInitializeHosted.mockResolvedValue({
    checkoutUrl: 'https://checkout.chapa.test/itest-recovery-session',
    reference: 'chapa-ref-rec',
  });
  mockVerifyPayment.mockImplementation(async (merchantReference) => ({
    status: 'SUCCESS',
    rawStatus: 'SUCCESS',
    amountMinor: 500000,
    currency: 'ETB',
    merchantReference,
    processorReference: `CHAPA-TX-rec-${merchantReference}`,
    checkoutUrl: null,
  }));
});

afterAll(async () => {
  // Always unsubscribe and remove ONLY the rows this run created — even if
  // a test failed halfway through setup. payment_outbox and
  // payment_recovery_issues cascade with their payments; history cascades
  // with the application; users go last.
  while (subscriptions.length > 0) {
    try {
      subscriptions.pop()?.();
    } catch {
      // already removed — ignore
    }
  }
  events.length = 0;
  try {
    if (applicationIds.length > 0) {
      await query('DELETE FROM payments WHERE application_id = ANY($1::bigint[])', [
        applicationIds,
      ]);
      await query('DELETE FROM applications WHERE id = ANY($1::bigint[])', [applicationIds]);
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

// ---------------------------------------------------------------------------
// 1. Crash recovery: confirmed / failed / cancelled + idempotency
// ---------------------------------------------------------------------------
test('crash recovery: confirmed → registered, failed/cancelled → approved, then idempotent', async () => {
  const appConfirmed = await createApprovedApplication('rec-confirmed');
  const appFailed = await createApprovedApplication('rec-failed');
  const appCancelled = await createApprovedApplication('rec-cancelled');

  const payConfirmed = await seedCrashState(appConfirmed, 'confirmed');
  const payFailed = await seedCrashState(appFailed, 'failed');
  const payCancelled = await seedCrashState(appCancelled, 'cancelled');

  // Crash state sanity: nothing synchronized yet.
  expect(await appStatus(appConfirmed)).toBe('payment_pending');
  expect((await paymentState(payConfirmed)).app_synced_at).toBeNull();

  const historyBefore = {
    confirmed: await historyCount(appConfirmed),
    failed: await historyCount(appFailed),
    cancelled: await historyCount(appCancelled),
  };

  // --- first sweep finishes all three interrupted transitions ---
  const processed = await recoverPayments();
  expect(processed).toBeGreaterThanOrEqual(3);

  expect(await appStatus(appConfirmed)).toBe('registered');
  expect(await appStatus(appFailed)).toBe('approved');
  expect(await appStatus(appCancelled)).toBe('approved');

  expect((await paymentState(payConfirmed)).app_synced_at).not.toBeNull();
  expect((await paymentState(payFailed)).app_synced_at).not.toBeNull();
  expect((await paymentState(payCancelled)).app_synced_at).not.toBeNull();

  // Exactly ONE new transition per application, actor = the student.
  expect(await historyCount(appConfirmed)).toBe(historyBefore.confirmed + 1);
  expect(await historyCount(appFailed)).toBe(historyBefore.failed + 1);
  expect(await historyCount(appCancelled)).toBe(historyBefore.cancelled + 1);
  const rowsConfirmed = await historyRows(appConfirmed);
  expect(rowsConfirmed[rowsConfirmed.length - 1]).toMatchObject({
    from_status: 'payment_pending',
    to_status: 'registered',
    action: 'payment_confirmed',
    actor_id: studentId,
  });

  // --- second sweep: fully idempotent, nothing changes ---
  await recoverPayments();
  expect(await historyCount(appConfirmed)).toBe(historyBefore.confirmed + 1);
  expect(await historyCount(appFailed)).toBe(historyBefore.failed + 1);
  expect(await historyCount(appCancelled)).toBe(historyBefore.cancelled + 1);
  expect(await issueCount(payConfirmed)).toBe(0); // no spurious issues
  expect(await issueCount(payFailed)).toBe(0);
  expect(await issueCount(payCancelled)).toBe(0);
});

// ---------------------------------------------------------------------------
// 2. Unexpected application status → recovery issue (manual investigation)
// ---------------------------------------------------------------------------
test('unexpected application status is recorded as a recovery issue, never discarded', async () => {
  const created = await request(app)
    .post('/api/applications')
    .set(bearer(studentToken))
    .send({ program_name: PROGRAM });
  expect(created.status).toBe(201);
  const appId: number = created.body.application.id;
  applicationIds.push(appId);
  await seedRequiredDocuments(appId, studentId as number);

  const submitted = await request(app)
    .post(`/api/applications/${appId}/submit`)
    .set(bearer(studentToken));
  expect(submitted.status).toBe(200);
  expect(await appStatus(appId)).toBe('submitted'); // NOT a recoverable state

  // A final payment exists while the application is somewhere unexpected.
  const { rows } = await query<{ id: number }>(
    `INSERT INTO payments (application_id, amount, currency, status, tx_id)
     VALUES ($1, 5000, 'ETB', 'confirmed', $2)
     RETURNING id`,
    [appId, `MOCK-TX-rec-${runId}-${randomUUID().slice(0, 8)}`],
  );
  const payId = rows[0].id;

  await recoverPayments();

  const issue = await query<{ app_status: string; detail: string }>(
    'SELECT app_status, detail FROM payment_recovery_issues WHERE payment_id = $1',
    [payId],
  );
  expect(issue.rows).toHaveLength(1);
  expect(issue.rows[0].app_status).toBe('submitted');
  expect(issue.rows[0].detail).toContain('unexpected status');

  // The application is untouched, the payment stays unsynchronized, and a
  // second sweep does not retry or duplicate the issue (excluded by filter).
  expect(await appStatus(appId)).toBe('submitted');
  expect((await paymentState(payId)).app_synced_at).toBeNull();
  await recoverPayments();
  expect(await issueCount(payId)).toBe(1);
});

// ---------------------------------------------------------------------------
// 3–4. Fencing-token lease: single claimer, expired-lease reclaim
// ---------------------------------------------------------------------------
test('two concurrent workers cannot claim the same payment (exactly one token)', async () => {
  const appId = await createApprovedApplication('claim-race');
  const payId = await seedCrashState(appId, 'confirmed');

  const [first, second] = await Promise.all([
    repository.claimRecoveryOperation(payId),
    repository.claimRecoveryOperation(payId),
  ]);

  const winners = [first, second].filter((token): token is string => token !== null);
  expect(winners).toHaveLength(1); // the conditional UPDATE admits exactly one
  expect(await paymentState(payId)).toMatchObject({ recovery_token: winners[0] });
});

test('an expired operation lease can be reclaimed by a new worker', async () => {
  const appId = await createApprovedApplication('lease-expiry');
  const payId = await seedCrashState(appId, 'failed');

  // A previous worker crashed while holding the lease (token set, expired).
  const crashedToken = randomUUID();
  await query(
    `UPDATE payments
        SET recovery_token = $2,
            recovery_lease_until = now() - interval '1 minute'
      WHERE id = $1`,
    [payId, crashedToken],
  );

  // The lease is free again → a new worker claims with a NEW fencing token.
  const reclaimed = await repository.claimRecoveryOperation(payId);
  expect(reclaimed).not.toBeNull();
  expect(reclaimed).not.toBe(crashedToken);
  expect((await paymentState(payId)).recovery_token).toBe(reclaimed);
});

// ---------------------------------------------------------------------------
// 5. Stale worker (old token) can never revert a newer state
// ---------------------------------------------------------------------------
test('a stale worker with an old token cannot revert a finalized payment', async () => {
  const appId = await createApprovedApplication('stale-compensate');
  const payId = await initiatePayment(appId); // real pending row + payment_pending app

  // Worker A finalizes (token A) — outbox row created atomically.
  const tokenA = await repository.claimPendingOperation(payId);
  expect(tokenA).not.toBeNull();
  const finalized = await repository.finalizeWithOutbox(
    payId,
    tokenA as string,
    'confirmed',
    (row) => ({
      applicationId: row.application_id,
      userId: studentId as number,
      paymentId: row.id,
      amount: Number(row.amount),
      txId: row.tx_id ?? '',
      confirmedAt: row.confirmed_at ? new Date(row.confirmed_at).toISOString() : '',
    }),
  );
  expect(finalized).not.toBeNull();
  expect(await outboxRow(payId)).not.toBeNull();

  // Worker A's lease expires; worker B claims (new token).
  await query(
    `UPDATE payments SET recovery_lease_until = now() - interval '1 minute' WHERE id = $1`,
    [payId],
  );
  const tokenB = await repository.claimRecoveryOperation(payId);
  expect(tokenB).not.toBeNull();
  expect(tokenB).not.toBe(tokenA);

  // Worker A's stale compensation must be rejected by the fencing token…
  expect(await repository.compensate(payId, tokenA as string, 'confirmed')).toBeNull();
  // …leaving both the payment and its queued event untouched.
  expect((await paymentState(payId)).status).toBe('confirmed');
  expect(await outboxRow(payId)).not.toBeNull();
});

// ---------------------------------------------------------------------------
// 5b. Stale recovery token cannot insert a recovery issue
// ---------------------------------------------------------------------------
test('a stale recovery token cannot insert an issue after reclaim or sync', async () => {
  const appId = await createApprovedApplication('stale-issue');
  const payId = await seedCrashState(appId, 'confirmed');

  // Worker A claims, then its lease expires (crash window).
  const tokenA = await repository.claimRecoveryOperation(payId);
  expect(tokenA).not.toBeNull();
  await query(
    `UPDATE payments SET recovery_lease_until = now() - interval '1 minute' WHERE id = $1`,
    [payId],
  );

  // Worker B reclaims with a NEW token.
  const tokenB = await repository.claimRecoveryOperation(payId);
  expect(tokenB).not.toBeNull();
  expect(tokenB).not.toBe(tokenA);

  const row = await repository.findById(payId);
  expect(row).not.toBeNull();

  // Worker A (stale token) tries to record an issue → fenced out.
  const staleInserted = await repository.markRecoveryIssue(
    row as NonNullable<typeof row>,
    tokenA as string,
    'draft',
    'stale worker issue',
  );
  expect(staleInserted).toBe(false);
  expect(await issueCount(payId)).toBe(0);

  // Worker B (current token) records the real issue → allowed.
  const freshInserted = await repository.markRecoveryIssue(
    row as NonNullable<typeof row>,
    tokenB as string,
    'submitted',
    'current worker issue',
  );
  expect(freshInserted).toBe(true);
  expect(await issueCount(payId)).toBe(1);

  // Once the payment is synchronized, even the CURRENT token cannot insert.
  await repository.markSynced(payId, tokenB as string);
  const afterSync = await repository.findById(payId);
  const syncedInserted = await repository.markRecoveryIssue(
    afterSync as NonNullable<typeof afterSync>,
    tokenB as string,
    'submitted',
    'issue after sync',
  );
  expect(syncedInserted).toBe(false);
  expect(await issueCount(payId)).toBe(1); // unchanged — only worker B's row
});

// ---------------------------------------------------------------------------
// 6–9. Outbox delivery: sync gate, zero subscribers, ack retry, at-least-once
// ---------------------------------------------------------------------------
// Shared state across these sequential steps (one payment, one outbox row).
let deliveryPaymentId: number | null = null;
let deliveryAppId: number | null = null;

test('no outbox delivery before the application is synchronized (even with a subscriber)', async () => {
  deliveryAppId = await createApprovedApplication('delivery');
  deliveryPaymentId = await initiatePayment(deliveryAppId);

  // Finalize + queue the event (atomic), but do NOT touch the application:
  // the classic crash window between payment write and application write.
  const token = await repository.claimPendingOperation(deliveryPaymentId);
  expect(token).not.toBeNull();
  const finalized = await repository.finalizeWithOutbox(
    deliveryPaymentId,
    token as string,
    'confirmed',
    (row) => ({
      applicationId: row.application_id,
      userId: studentId as number,
      paymentId: row.id,
      amount: Number(row.amount),
      txId: row.tx_id ?? '',
      confirmedAt: row.confirmed_at ? new Date(row.confirmed_at).toISOString() : '',
    }),
  );
  expect(finalized).not.toBeNull();
  expect((await paymentState(deliveryPaymentId)).app_synced_at).toBeNull();

  events.length = 0;
  const unsubscribe = subscribeConfirmed((payload) => {
    events.push(payload);
  });

  expect(await dispatchOutbox()).toBe(0); // gated on app_synced_at
  const row = await outboxRow(deliveryPaymentId);
  expect(row?.delivered_at).toBeNull();
  expect(row?.attempts).toBe(0); // never even claimed
  expect(events).toHaveLength(0);

  unsubscribe(); // next step runs with ZERO subscribers
});

test('zero subscribers → row stays queued with the documented retry reason', async () => {
  expect(deliveryPaymentId).not.toBeNull();
  const payId = deliveryPaymentId as number;

  // Finish the interrupted transition for real (recovery), so only the
  // subscriber requirement remains. The crashed worker's operation lease
  // must expire first — exactly what happens in production after a crash.
  await query(
    `UPDATE payments SET recovery_lease_until = now() - interval '1 minute' WHERE id = $1`,
    [payId],
  );
  await recoverPayments();
  expect((await paymentState(payId)).app_synced_at).not.toBeNull();
  expect(await appStatus(deliveryAppId as number)).toBe('registered');

  await makeDue(payId);
  expect(await dispatchOutbox()).toBe(0); // subscribed: 0 → not delivered

  const row = await outboxRow(payId);
  expect(row?.delivered_at).toBeNull();
  expect(row?.attempts).toBe(1);
  expect(row?.last_error).toBe('no subscribers yet');
  expect(events).toHaveLength(0);
});

test('a failed async subscriber is retried and the redelivery succeeds (ack rules)', async () => {
  expect(deliveryPaymentId).not.toBeNull();
  const payId = deliveryPaymentId as number;

  let flakyCalls = 0;
  const flakyHandler = async (payload: ConfirmedPayload): Promise<void> => {
    flakyCalls += 1;
    if (flakyCalls === 1) throw new Error('simulated subscriber failure');
    events.push(payload);
  };
  const unsubscribe = subscribeConfirmed(flakyHandler);

  await makeDue(payId);
  expect(await dispatchOutbox()).toBe(0); // acked 0/1 → retry, not delivered
  expect(flakyCalls).toBe(1);
  let row = await outboxRow(payId);
  expect(row?.delivered_at).toBeNull();
  expect(row?.last_error).toBe('acked 0/1 subscribers');
  expect(row?.attempts).toBe(2);

  await makeDue(payId);
  expect(await dispatchOutbox()).toBe(1); // acked 1/1 → delivered
  expect(flakyCalls).toBe(2);
  row = await outboxRow(payId);
  expect(row?.delivered_at).not.toBeNull();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    applicationId: deliveryAppId,
    userId: studentId,
    paymentId: payId,
    amount: 5000,
    // Payload built from the row above: tx_id stays NULL until a Chapa
    // verification attaches the provider reference.
    txId: '',
    confirmedAt: expect.any(String),
  });

  unsubscribe();
});

test('crash after ack but before the delivered flag → redelivery (at-least-once)', async () => {
  expect(deliveryPaymentId).not.toBeNull();
  const payId = deliveryPaymentId as number;

  let calls = 0;
  const unsubscribe = subscribeConfirmed(() => {
    calls += 1;
  });

  // Simulate the crash: the handler already ran (ack happened) but the
  // delivered_at write never committed.
  await query(
    `UPDATE payment_outbox
        SET delivered_at = NULL, next_attempt_at = now()
      WHERE payment_id = $1`,
    [payId],
  );

  expect(await dispatchOutbox()).toBe(1);
  expect(calls).toBe(1); // handler ran AGAIN → at-least-once, never exactly-once
  expect((await outboxRow(payId))?.delivered_at).not.toBeNull();

  unsubscribe();
});

// ---------------------------------------------------------------------------
// 10. Full HTTP flow: initiate → Chapa verify → queued → delivered
// ---------------------------------------------------------------------------
test('HTTP flow: Chapa verify SUCCESS queues the event and delivers it to a subscriber', async () => {
  const appId = await createApprovedApplication('http-flow');
  const payId = await initiatePayment(appId);

  events.length = 0;
  const unsubscribe = subscribeConfirmed((payload) => {
    events.push(payload);
  });

  const res = await request(app)
    .post(`/api/payments/${payId}/verify`)
    .set(bearer(studentToken))
    .send({});

  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ providerStatus: 'SUCCESS', changed: true });
  expect(res.body.payment).toMatchObject({ id: payId, status: 'confirmed' });
  expect(res.body.application).toMatchObject({ id: appId, status: 'registered' });

  // Payment synced + outbox row delivered in the same request (dispatcher is
  // awaited before the response).
  const state = await paymentState(payId);
  expect(state.app_synced_at).not.toBeNull();
  const row = await outboxRow(payId);
  expect(row?.delivered_at).not.toBeNull();
  expect(row?.attempts).toBe(1);

  expect(events).toHaveLength(1);
  expect(events[0]).toEqual({
    applicationId: appId,
    userId: studentId,
    paymentId: payId,
    amount: 5000,
    // Provider reference attached by the verification.
    txId: expect.stringMatching(/^CHAPA-TX-rec-/),
    confirmedAt: expect.any(String),
  });

  // Duplicate verification → idempotent 200 (already final, provider agrees),
  // still exactly one event and one transition.
  const again = await request(app)
    .post(`/api/payments/${payId}/verify`)
    .set(bearer(studentToken))
    .send({});
  expect(again.status).toBe(200);
  expect(again.body.changed).toBe(false);
  expect(events).toHaveLength(1);

  unsubscribe();
});

// ---------------------------------------------------------------------------
// 11. Lazy crash recovery through the HTTP verify / initiate retry paths
// ---------------------------------------------------------------------------
test('verify retry on a crashed payment heals the application (idempotent 200)', async () => {
  const appId = await createApprovedApplication('lazy-http');
  const payId = await initiatePayment(appId);

  // Crash after finalization: payment final, application stuck, nothing synced.
  await query(
    `UPDATE payments SET status = 'confirmed', confirmed_at = now() WHERE id = $1`,
    [payId],
  );

  const res = await request(app)
    .post(`/api/payments/${payId}/verify`)
    .set(bearer(studentToken))
    .send({});

  // Provider confirms the recorded final state → idempotent 200, no conflict…
  expect(res.status).toBe(200);
  expect(res.body.changed).toBe(false);
  // …and lazy recovery finished the interrupted transition:
  expect(await appStatus(appId)).toBe('registered');
  expect((await paymentState(payId)).app_synced_at).not.toBeNull();
  const rows = await historyRows(appId);
  expect(rows[rows.length - 1]).toMatchObject({
    from_status: 'payment_pending',
    to_status: 'registered',
    action: 'payment_confirmed',
  });
});

test('initiate retry on an application stuck in payment_pending heals it first', async () => {
  const appId = await createApprovedApplication('lazy-initiate');
  const payId = await initiatePayment(appId);

  // Crash after a FAILED provider result: payment failed, app stuck.
  await query(`UPDATE payments SET status = 'failed' WHERE id = $1`, [payId]);

  const res = await request(app)
    .post(`/api/applications/${appId}/payments`)
    .set(bearer(studentToken))
    .send({});

  // Recovery returned the application to `approved`, so the retry succeeded.
  expect(res.status).toBe(201);
  expect(res.body.payment.id).not.toBe(payId); // a fresh pending row
  expect(res.body.application.status).toBe('payment_pending');
  expect((await paymentState(payId)).app_synced_at).not.toBeNull();
  expect((await paymentState(payId)).status).toBe('failed');
});
