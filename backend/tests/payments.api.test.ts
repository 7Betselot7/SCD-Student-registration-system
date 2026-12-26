/**
 * Payment Adapter Component — API/integration tests (Supertest, Chapa).
 *
 * Runs the real Express app (routes + service + middleware + error handling)
 * with in-memory repositories for BOTH components — the REAL Application
 * Management state machine (transition table, history writes), the REAL
 * EventBus and the REAL verification fulfilment logic are exercised; the
 * Chapa client (./chapa) is mocked, so NO network call ever leaves the
 * process (setupEnv pins CHAPA_BASE_URL to a non-routable host as well).
 *
 * Covered: initiation gates (approved-only, ownership, roles, config),
 * duplicate / concurrent initiation, resume of incomplete attempts,
 * hosted-checkout open + definite/ambiguous provider failures, the verify
 * endpoint (all provider statuses, mismatch rejection, idempotency),
 * the HMAC-signed webhook (signature, live-mode, amount checks, 503
 * retry rules), payment history access, the persistent payment receipt
 * (owner/registrar, verified-data only), forged-input rejection and the
 * `payment.confirmed` publish rules.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createHmac } from 'crypto';

// Task 8 opt-out: Notification subscribes inside createApp(). This suite
// asserts ZERO-subscriber outbox semantics ("no subscribers yet", late
// subscriber) and must stay PostgreSQL-free — disable the notification
// wiring; subscribers are managed explicitly per test below.
jest.mock('../src/components/notifications', () => ({
  notificationsRouter: require('express').Router(),
  subscribeNotificationHandlers: jest.fn(() => () => {}),
}));

// Chapa network boundary: real classes/errors, mocked HTTP.
jest.mock('../src/components/payments/chapa', () => {
  const actual = jest.requireActual('../src/components/payments/chapa');
  return {
    ...actual,
    assertChapaConfigured: jest.fn(),
    initializeHosted: jest.fn(),
    verifyPayment: jest.fn(),
    isChapaConfigured: jest.fn(() => true),
  };
});

// Auth socket: keep the REAL authenticate/requireRole/verifyToken (JWT-only,
// no DB) and stub only the getUserName port so receipt tests never open a
// PostgreSQL connection.
jest.mock('../src/components/auth', () => {
  const actual = jest.requireActual('../src/components/auth') as Record<string, unknown>;
  return {
    ...actual,
    getUserName: jest.fn(async () => 'Synthetic Student'),
  };
});

// In-memory applications + history store (same factory as review.api.test.ts).
jest.mock('../src/components/applications/repository', () => {
  type AnyRow = Record<string, any>;
  const apps: AnyRow[] = [];
  const history: AnyRow[] = [];
  let nextAppId = 1;
  let nextHistoryId = 1;

  return {
    __apps: apps,
    __history: history,
    __reset(): void {
      apps.length = 0;
      history.length = 0;
      nextAppId = 1;
      nextHistoryId = 1;
    },
    create: async ({ studentId, programName }: { studentId: number; programName: string }) => {
      const now = new Date();
      const app = {
        id: nextAppId++,
        student_id: studentId,
        status: 'draft',
        program_name: programName,
        submitted_at: null,
        created_at: now,
        updated_at: now,
      };
      apps.push(app);
      history.push({
        id: nextHistoryId++,
        application_id: app.id,
        from_status: null,
        to_status: 'draft',
        action: 'create',
        actor_id: studentId,
        comment: null,
        created_at: new Date(),
      });
      return { ...app };
    },
    findById: async (id: number) => apps.find((a) => a.id === id) ?? null,
    listByStudent: async (studentId: number) =>
      apps.filter((a) => a.student_id === studentId).sort((a, b) => b.id - a.id),
    listAll: async () => [...apps].sort((a, b) => b.id - a.id),
    updateProgramName: async (id: number, expectedStatus: string, programName: string) => {
      const app = apps.find((a) => a.id === id);
      if (!app || app.status !== expectedStatus) return null;
      app.program_name = programName;
      app.updated_at = new Date();
      return { ...app };
    },
    applyTransition: async (input: {
      id: number;
      fromStatus: string;
      toStatus: string;
      action: string;
      actorId: number | null;
      reason?: string;
      setsSubmittedAt: boolean;
    }) => {
      const app = apps.find((a) => a.id === input.id);
      if (!app || app.status !== input.fromStatus) return null;
      app.status = input.toStatus;
      app.updated_at = new Date();
      if (input.setsSubmittedAt) app.submitted_at = new Date();
      history.push({
        id: nextHistoryId++,
        application_id: app.id,
        from_status: input.fromStatus,
        to_status: input.toStatus,
        action: input.action,
        actor_id: input.actorId,
        comment: input.reason ?? null,
        created_at: new Date(),
      });
      return { ...app };
    },
    listHistory: async (applicationId: number) =>
      history
        .filter((h) => h.application_id === applicationId)
        .sort((a, b) => a.id - b.id)
        .map((h) => ({ ...h })),
    getReportRows: async () => [...apps],
  };
});

// In-memory payments + outbox store mirroring the real repository: the
// shared fencing-token lease, token-conditional writes, the transactional
// outbox (finalize builds the payload via the real callback), recovery
// candidates, Chapa attempt bookkeeping and delivery backoff — all with
// JS-atomic check+mutate steps (no awaits between check and write, so races
// behave like single-row SQL).
jest.mock('../src/components/payments/repository', () => {
  type AnyRow = Record<string, any>;
  const { randomUUID } = require('crypto') as typeof import('crypto');
  const payments: AnyRow[] = [];
  const outbox: AnyRow[] = [];
  const issues: AnyRow[] = [];
  let outboxSeq = 0;

  const now = () => new Date();
  const leaseFree = (row: AnyRow): boolean =>
    !row.recovery_lease_until ||
    new Date(row.recovery_lease_until).getTime() <= Date.now();
  const deliveryFree = (row: AnyRow): boolean =>
    !row.delivery_lease_until ||
    new Date(row.delivery_lease_until).getTime() <= Date.now();
  const takeLease = (row: AnyRow): string => {
    row.recovery_token = randomUUID();
    row.recovery_lease_until = new Date(Date.now() + 30_000);
    return row.recovery_token as string;
  };
  const clearLease = (row: AnyRow): void => {
    row.recovery_token = null;
    row.recovery_lease_until = null;
  };
  const PATCH_COLUMNS: Record<string, string> = {
    merchantReference: 'merchant_reference',
    idempotencyKey: 'idempotency_key',
    checkoutUrl: 'checkout_url',
    chapaReference: 'chapa_reference',
    txId: 'tx_id',
    serviceFeeMinor: 'service_fee_minor',
    paymentMethod: 'payment_method',
  };

  return {
    __payments: payments,
    __outbox: outbox,
    __issues: issues,
    __reset(): void {
      payments.length = 0;
      outbox.length = 0;
      issues.length = 0;
      outboxSeq = 0;
    },
    createPending: async (input: {
      applicationId: number;
      amount: number;
      currency: string;
      txId?: string | null;
    }) => {
      const duplicate = payments.some(
        (p) => p.application_id === input.applicationId && p.status === 'pending',
      );
      if (duplicate) {
        // Same SQLSTATE as uq_payments_one_pending.
        throw Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
        });
      }
      const payment = {
        // Max+1 so tests that push rows directly never collide with new ids.
        id: payments.reduce((max, p) => Math.max(max, p.id), 0) + 1,
        application_id: input.applicationId,
        amount: String(input.amount), // pg NUMERIC arrives as a string
        currency: input.currency,
        status: 'pending',
        tx_id: input.txId ?? null,
        created_at: now(),
        confirmed_at: null,
        app_synced_at: null,
        recovery_token: randomUUID(), // createPending leases the row (fencing)
        recovery_lease_until: new Date(Date.now() + 30_000),
        merchant_reference: null,
        idempotency_key: null,
        checkout_url: null,
        chapa_reference: null,
        service_fee_minor: null,
        payment_method: null,
      };
      payments.push(payment);
      return { ...payment };
    },
    findById: async (id: number) => {
      const payment = payments.find((p) => p.id === id);
      return payment ? { ...payment } : null;
    },
    listByApplication: async (applicationId: number) =>
      payments
        .filter((p) => p.application_id === applicationId)
        .sort((a, b) => a.id - b.id)
        .map((p) => ({ ...p })),
    findPendingByApplication: async (applicationId: number) => {
      const row = payments.find(
        (p) => p.application_id === applicationId && p.status === 'pending',
      );
      return row ? { ...row } : null;
    },
    findByMerchantReference: async (merchantReference: string) => {
      const row = payments.find((p) => p.merchant_reference === merchantReference);
      return row ? { ...row } : null;
    },
    attachProviderRefs: async (id: number, token: string, patch: Record<string, unknown>) => {
      const row = payments.find((p) => p.id === id);
      if (!row || row.status !== 'pending' || row.recovery_token !== token) return null;
      for (const [key, column] of Object.entries(PATCH_COLUMNS)) {
        const value = patch[key];
        if (value !== undefined) row[column] = value;
      }
      return { ...row };
    },
    listPendingReconciliationCandidates: async (limit = 20, olderThanSeconds = 60) => {
      const cutoff = Date.now() - olderThanSeconds * 1000;
      return payments
        .filter(
          (p) =>
            p.status === 'pending' &&
            !p.app_synced_at &&
            p.merchant_reference !== null &&
            leaseFree(p) &&
            new Date(p.created_at).getTime() < cutoff,
        )
        .sort((a, b) => a.id - b.id)
        .slice(0, limit)
        .map((p) => ({ ...p }));
    },

    // --- shared fencing-token operation lease ---
    claimPendingOperation: async (id: number) => {
      const p = payments.find((row) => row.id === id);
      if (!p || p.status !== 'pending' || p.app_synced_at || !leaseFree(p)) return null;
      return takeLease(p);
    },
    claimRecoveryOperation: async (id: number) => {
      const p = payments.find((row) => row.id === id);
      if (!p || p.status === 'pending' || p.app_synced_at || !leaseFree(p)) return null;
      return takeLease(p);
    },
    releaseLease: async (id: number, token: string) => {
      const p = payments.find((row) => row.id === id);
      if (!p || p.recovery_token !== token || p.app_synced_at) return false;
      clearLease(p);
      return true;
    },
    markSynced: async (id: number, token: string) => {
      const p = payments.find((row) => row.id === id);
      if (!p || p.recovery_token !== token || p.app_synced_at) return false;
      p.app_synced_at = now();
      clearLease(p);
      return true;
    },

    // --- finalisation / compensation (token-fenced, outbox atomic) ---
    finalizeWithOutbox: async (
      id: number,
      token: string,
      next: string,
      buildPayload: (row: AnyRow) => Record<string, unknown>,
    ) => {
      const p = payments.find((row) => row.id === id);
      if (!p || p.status !== 'pending' || p.recovery_token !== token) return null;
      p.status = next;
      if (next === 'confirmed') p.confirmed_at = now();
      if (next === 'confirmed') {
        outbox.push({
          id: ++outboxSeq,
          payment_id: id,
          event_name: 'payment.confirmed',
          payload: buildPayload({ ...p }),
          delivered_at: null,
          attempts: 0,
          last_error: null,
          next_attempt_at: now(),
          delivery_lease_until: null,
          delivery_token: null,
          created_at: now(),
        });
      }
      return { ...p };
    },
    compensate: async (id: number, token: string, from: string) => {
      const p = payments.find((row) => row.id === id);
      if (!p || p.status !== from || p.recovery_token !== token || p.app_synced_at) {
        return null;
      }
      p.status = 'pending';
      if (from === 'confirmed') p.confirmed_at = null;
      clearLease(p);
      for (let i = outbox.length - 1; i >= 0; i--) {
        if (outbox[i].payment_id === id && !outbox[i].delivered_at) outbox.splice(i, 1);
      }
      return { ...p };
    },
    failFromPending: async (id: number, token: string) => {
      const p = payments.find((row) => row.id === id);
      if (!p || p.status !== 'pending' || p.recovery_token !== token) return null;
      p.status = 'failed';
      clearLease(p);
      return { ...p };
    },
    failStalePending: async (applicationId: number, olderThanMinutes: number) => {
      let count = 0;
      const cutoff = Date.now() - olderThanMinutes * 60 * 1000;
      for (const p of payments) {
        if (
          p.application_id === applicationId &&
          p.status === 'pending' &&
          !p.app_synced_at &&
          leaseFree(p) &&
          new Date(p.created_at).getTime() < cutoff
        ) {
          p.status = 'failed';
          clearLease(p);
          count += 1;
        }
      }
      return count;
    },

    // --- recovery sweep ---
    listRecoveryCandidates: async (limit = 20, applicationId?: number) =>
      payments
        .filter(
          (p) =>
            p.status !== 'pending' &&
            !p.app_synced_at &&
            leaseFree(p) &&
            !issues.some((i) => i.payment_id === p.id) &&
            (applicationId === undefined || p.application_id === applicationId),
        )
        .sort((a, b) => a.id - b.id)
        .slice(0, limit)
        .map((p) => ({ ...p })),
    markRecoveryIssue: async (
      payment: AnyRow,
      token: string,
      appStatus: string,
      detail: string,
    ) => {
      // Fenced like the real SQL: only while unsynced AND still holding
      // this worker's recovery token; first issue wins.
      const p = payments.find((row) => row.id === payment.id);
      if (!p || p.app_synced_at || p.recovery_token !== token) return false;
      if (issues.some((i) => i.payment_id === payment.id)) return false;
      issues.push({
        payment_id: payment.id,
        application_id: payment.application_id,
        payment_status: payment.status,
        app_status: appStatus,
        detail,
        created_at: now(),
      });
      return true;
    },

    // --- outbox dispatch (at-least-once) ---
    listOutboxCandidates: async (limit = 20) =>
      outbox
        .filter((o) => {
          const p = payments.find((row) => row.id === o.payment_id);
          return (
            !o.delivered_at &&
            !!p?.app_synced_at &&
            new Date(o.next_attempt_at).getTime() <= Date.now() &&
            deliveryFree(o)
          );
        })
        .sort((a, b) => a.id - b.id)
        .slice(0, limit)
        .map((o) => ({ ...o })),
    claimOutboxDelivery: async (id: number) => {
      const o = outbox.find((row) => row.id === id);
      const p = o ? payments.find((row) => row.id === o.payment_id) : undefined;
      if (!o || o.delivered_at || !p?.app_synced_at || !deliveryFree(o)) return null;
      o.delivery_token = randomUUID();
      o.delivery_lease_until = new Date(Date.now() + 30_000);
      o.attempts += 1;
      return { ...o };
    },
    markOutboxDelivered: async (id: number, token: string) => {
      const o = outbox.find((row) => row.id === id);
      if (!o || o.delivery_token !== token || o.delivered_at) return false;
      o.delivered_at = now();
      o.delivery_token = null;
      o.delivery_lease_until = null;
      o.last_error = null;
      return true;
    },
    markOutboxRetry: async (id: number, token: string, error: string, retryInSeconds: number) => {
      const o = outbox.find((row) => row.id === id);
      if (!o || o.delivery_token !== token || o.delivered_at) return false;
      o.delivery_token = null;
      o.delivery_lease_until = null;
      o.last_error = error;
      o.next_attempt_at = new Date(Date.now() + retryInSeconds * 1000);
      return true;
    },
  };
});

import { createApp } from '../src/app';
import { eventBus } from '../src/core/eventBus';
import { dispatchOutbox } from '../src/components/payments/recovery';
import * as chapa from '../src/components/payments/chapa';

const app = createApp();
const appsRepo = jest.requireMock('../src/components/applications/repository');
const payRepo = jest.requireMock('../src/components/payments/repository');
const mockInitializeHosted = chapa.initializeHosted as jest.MockedFunction<
  typeof chapa.initializeHosted
>;
const mockVerifyPayment = chapa.verifyPayment as jest.MockedFunction<typeof chapa.verifyPayment>;

/** Tokens are crafted directly — authenticate() only verifies the JWT. */
function tokenFor(userId: number, role: 'student' | 'registrar'): string {
  return jwt.sign({ role }, process.env.JWT_SECRET!, {
    subject: String(userId),
    expiresIn: 3600,
  });
}

const student = tokenFor(1, 'student');
const otherStudent = tokenFor(2, 'student');
const registrar = tokenFor(9, 'registrar');
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const CHECKOUT_URL = 'https://checkout.chapa.test/session-1';

function seedApplication(status: string, studentId = 1): number {
  const id = appsRepo.__apps.length + 1;
  appsRepo.__apps.push({
    id,
    student_id: studentId,
    status,
    program_name: 'Software Engineering',
    submitted_at: status === 'draft' ? null : new Date(),
    created_at: new Date(),
    updated_at: new Date(),
  });
  return id;
}

/** Seed an application already in payment_pending with its pending payment. */
function seedPaymentPending(studentId = 1): { appId: number; paymentId: number } {
  const appId = seedApplication('payment_pending', studentId);
  const paymentId =
    payRepo.__payments.reduce((max: number, p: any) => Math.max(max, p.id), 0) + 1;
  payRepo.__payments.push({
    id: paymentId,
    application_id: appId,
    amount: '5000.00',
    currency: 'ETB',
    status: 'pending',
    tx_id: null,
    created_at: new Date(),
    confirmed_at: null,
    app_synced_at: null,
    recovery_token: null,
    recovery_lease_until: null,
    merchant_reference: `scd${appId}-${paymentId}`,
    idempotency_key: `idem-${paymentId}`,
    checkout_url: CHECKOUT_URL,
    chapa_reference: 'chapa-ref-seed',
    service_fee_minor: null,
    payment_method: null,
  });
  return { appId, paymentId };
}

/** Seed an application with an already-CONFIRMED provider-verified payment. */
function seedConfirmedPayment(studentId = 1): { appId: number; paymentId: number } {
  const appId = seedApplication('registered', studentId);
  const paymentId =
    payRepo.__payments.reduce((max: number, p: any) => Math.max(max, p.id), 0) + 1;
  payRepo.__payments.push({
    id: paymentId,
    application_id: appId,
    amount: '5000.00',
    currency: 'ETB',
    status: 'confirmed',
    tx_id: 'HCVi3ZQVq3fd',
    created_at: new Date('2026-12-20T10:00:00.000Z'),
    confirmed_at: new Date('2026-12-20T10:05:00.000Z'),
    app_synced_at: new Date('2026-12-20T10:05:00.000Z'),
    recovery_token: null,
    recovery_lease_until: null,
    merchant_reference: `scd${appId}-${paymentId}`,
    idempotency_key: `idem-${paymentId}`,
    checkout_url: null,
    chapa_reference: 'HCVi3ZQVq3fd',
    service_fee_minor: 12500, // verified Chapa fee (125.00 ETB)
    payment_method: 'telebirr',
  });
  return { appId, paymentId };
}

function initiate(applicationId: number | string, token = student, body: Record<string, unknown> = {}) {
  return request(app)
    .post(`/api/applications/${applicationId}/payments`)
    .set(bearer(token))
    .send(body);
}

function verify(paymentId: number | string, token = student) {
  return request(app).post(`/api/payments/${paymentId}/verify`).set(bearer(token)).send({});
}

function history(applicationId: number | string, token: string) {
  return request(app).get(`/api/applications/${applicationId}/payments`).set(bearer(token));
}

function receipt(paymentId: number | string, token: string) {
  return request(app).get(`/api/payments/${paymentId}/receipt`).set(bearer(token));
}

// Captured at load: the "secret not configured" test deletes the env var,
// but must still be able to SIGN the body it sends.
const WEBHOOK_SECRET = process.env.CHAPA_WEBHOOK_SECRET!;

/** Sign an arbitrary raw body with the fixture webhook secret. */
function sign(body: string): string {
  return createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');
}

function webhookSend(raw: string, signature?: string | null) {
  const req = request(app)
    .post('/api/webhooks/chapa')
    .set('Content-Type', 'application/json');
  if (signature !== undefined && signature !== null) req.set('x-chapa-signature', signature);
  return req.send(raw);
}

type ConfirmedPayload = {
  applicationId: number;
  userId: number;
  paymentId: number;
  amount: number;
  txId: string;
  confirmedAt: string;
};

const successVerification = {
  status: 'SUCCESS' as const,
  rawStatus: 'SUCCESS',
  amountMinor: 500000,
  currency: 'ETB',
  merchantReference: 'scd1-1',
  processorReference: 'CHAPA-PROC-1',
  checkoutUrl: null,
};

let events: ConfirmedPayload[] = [];
let unsubscribe: () => void = () => undefined;

beforeEach(() => {
  appsRepo.__reset();
  payRepo.__reset();
  seedApplication('approved'); // application 1 → student 1
  events = [];
  unsubscribe = eventBus.subscribe('payment.confirmed', (payload) => {
    events.push(payload);
  });
  mockInitializeHosted.mockResolvedValue({ checkoutUrl: CHECKOUT_URL, reference: 'chapa-ref-1' });
  mockVerifyPayment.mockResolvedValue(successVerification);
});

afterEach(() => unsubscribe());

// ---------------------------------------------------------------------------
// Initiate payment
// ---------------------------------------------------------------------------
describe('POST /api/applications/:id/payments', () => {
  test('approved application → 201, pending attempt + checkout URL, payment_pending transition + history', async () => {
    const res = await initiate(1);

    expect(res.status).toBe(201);
    expect(res.body.payment).toMatchObject({
      applicationId: 1,
      status: 'pending',
      amount: 5000, // synthetic configured demo fee
      currency: 'ETB',
      txId: null, // no transaction id until the provider confirms
      checkoutUrl: CHECKOUT_URL,
      confirmedAt: null,
    });
    expect(res.body.application).toMatchObject({ id: 1, status: 'payment_pending' });

    // Idempotent attempt refs persisted before/after the provider call.
    const row = payRepo.__payments[0];
    expect(row.merchant_reference).toBe('scd1-1');
    expect(row.idempotency_key).toEqual(expect.any(String));
    expect(row.checkout_url).toBe(CHECKOUT_URL);
    expect(mockInitializeHosted).toHaveBeenCalledWith(
      expect.objectContaining({
        amountMinor: 500000,
        currency: 'ETB',
        merchantReference: 'scd1-1',
        idempotencyKey: expect.any(String),
        returnUrl: expect.stringContaining('payment=1'),
      }),
    );

    const rows = appsRepo.__history.filter((h: any) => h.application_id === 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      from_status: 'approved',
      to_status: 'payment_pending',
      action: 'payment_initiated',
      actor_id: 1,
      comment: null,
    });
    expect(events).toHaveLength(0); // no event at initiation
  });

  test('client-supplied amount, currency, status, tx_id and student_id are ignored', async () => {
    const res = await initiate(1, student, {
      amount: 1,
      currency: 'USD',
      status: 'confirmed',
      tx_id: 'forged',
      txId: 'forged',
      student_id: 999,
      application_id: 999,
    });

    expect(res.status).toBe(201);
    expect(res.body.payment).toMatchObject({
      applicationId: 1, // from the path + ownership, not the body
      status: 'pending',
      amount: 5000,
      currency: 'ETB',
      txId: null,
    });
    expect(res.body.payment.txId).not.toBe('forged');
    expect(res.body.application.student_id).toBe(1);
  });

  test('every non-approved status without a resumable attempt → 409', async () => {
    for (const status of ['draft', 'submitted', 'needs_adjustment', 'rejected', 'payment_pending', 'registered']) {
      appsRepo.__reset();
      const id = seedApplication(status);
      const res = await initiate(id);
      expect(res.status).toBe(409);
      expect(res.body.error).toContain(status);
      expect(payRepo.__payments).toHaveLength(0);
    }
  });

  test('active attempt WITH checkout URL (unique index) → 409 even while application is approved', async () => {
    // Stale-state simulation: approved application + existing ACTIVE row.
    payRepo.__payments.push({
      id: 1,
      application_id: 1,
      amount: '5000.00',
      currency: 'ETB',
      status: 'pending',
      tx_id: null,
      created_at: new Date(), // fresh → not healed by failStalePending
      confirmed_at: null,
      app_synced_at: null,
      recovery_token: null,
      recovery_lease_until: null,
      merchant_reference: 'scd1-1',
      idempotency_key: 'idem-1',
      checkout_url: CHECKOUT_URL,
      chapa_reference: null,
    });

    const res = await initiate(1);

    expect(res.status).toBe(409);
    expect(res.body.error).toContain('already pending');
    expect(payRepo.__payments).toHaveLength(1);
    expect(appsRepo.__apps[0].status).toBe('approved'); // no transition
    expect(mockInitializeHosted).not.toHaveBeenCalled();
  });

  test('incomplete attempt WITHOUT checkout URL (crash / ambiguous init) → resumed, not duplicated', async () => {
    payRepo.__payments.push({
      id: 1,
      application_id: 1,
      amount: '5000.00',
      currency: 'ETB',
      status: 'pending',
      tx_id: null,
      created_at: new Date(),
      confirmed_at: null,
      app_synced_at: null,
      recovery_token: null,
      recovery_lease_until: null,
      merchant_reference: 'scd1-1',
      idempotency_key: 'idem-original', // SAME key must be reused
      checkout_url: null,
      chapa_reference: null,
    });

    const res = await initiate(1);

    expect(res.status).toBe(201);
    expect(payRepo.__payments).toHaveLength(1); // same attempt, no new row
    expect(res.body.payment.checkoutUrl).toBe(CHECKOUT_URL);
    expect(mockInitializeHosted).toHaveBeenCalledWith(
      expect.objectContaining({
        merchantReference: 'scd1-1',
        idempotencyKey: 'idem-original', // REUSED verbatim → Chapa deduplicates
      }),
    );
    expect(appsRepo.__apps[0].status).toBe('payment_pending'); // transition completed
  });

  test('concurrent initiation → exactly one 201 and one 409, one pending payment', async () => {
    const [a, b] = await Promise.all([initiate(1), initiate(1)]);

    const statuses = [a.status, b.status].sort((x, y) => x - y);
    expect(statuses).toEqual([201, 409]);

    const pending = payRepo.__payments.filter((p: any) => p.status === 'pending');
    expect(pending).toHaveLength(1);
    expect(appsRepo.__apps[0].status).toBe('payment_pending');
    const transitions = appsRepo.__history.filter(
      (h: any) => h.application_id === 1 && h.action === 'payment_initiated',
    );
    expect(transitions).toHaveLength(1);
    expect(events).toHaveLength(0);
  });

  test('stale pending payment from a failed compensation is healed on the next initiation', async () => {
    // Simulates the documented partial failure: a pending row survived while
    // the application stayed approved (compensation could not run).
    payRepo.__payments.push({
      id: 1,
      application_id: 1,
      amount: '5000.00',
      currency: 'ETB',
      status: 'pending',
      tx_id: null,
      created_at: new Date(Date.now() - 6 * 60 * 1000), // older than 5 minutes
      confirmed_at: null,
      app_synced_at: null,
      recovery_token: null,
      recovery_lease_until: null,
      merchant_reference: 'scd1-1',
      idempotency_key: 'idem-orphan',
      checkout_url: null,
      chapa_reference: null,
    });

    const res = await initiate(1);

    expect(res.status).toBe(201);
    expect(payRepo.__payments[0].status).toBe('failed'); // orphan healed
    expect(payRepo.__payments[1]).toMatchObject({ id: 2, status: 'pending' }); // fresh row
    expect(appsRepo.__apps[0].status).toBe('payment_pending');
    expect(events).toHaveLength(0);
  });

  test('definite provider rejection → attempt failed, application reopened, 502', async () => {
    mockInitializeHosted.mockRejectedValue(
      new chapa.ChapaRejectionError('amount is below minimum', 400),
    );

    const res = await initiate(1);

    expect(res.status).toBe(502);
    expect(res.body.error).toContain('refused');
    expect(payRepo.__payments[0].status).toBe('failed');
    expect(appsRepo.__apps[0].status).toBe('approved'); // clean retryable state
    expect(events).toHaveLength(0);
  });

  test('ambiguous provider failure (timeout) → attempt STAYS pending, 502 says retry', async () => {
    mockInitializeHosted.mockRejectedValue(new chapa.ChapaUnavailableError('request timed out'));

    const res = await initiate(1);

    expect(res.status).toBe(502);
    expect(res.body.error).toContain('resume');
    expect(payRepo.__payments[0].status).toBe('pending'); // resumable
    expect(payRepo.__payments[0].checkout_url).toBeNull();
    expect(appsRepo.__apps[0].status).toBe('payment_pending');
    expect(events).toHaveLength(0);

    // Provider recovers → a retry resumes the SAME attempt (same row,
    // same idempotency key) instead of creating a second one.
    mockInitializeHosted.mockResolvedValue({ checkoutUrl: CHECKOUT_URL, reference: 'chapa-ref-1' });
    const retry = await initiate(1);
    expect(retry.status).toBe(201);
    expect(payRepo.__payments).toHaveLength(1);
    expect(retry.body.payment.checkoutUrl).toBe(CHECKOUT_URL);
  });

  test("another student's application → 404", async () => {
    const res = await initiate(1, otherStudent);
    expect(res.status).toBe(404);
    expect(payRepo.__payments).toHaveLength(0);
  });

  test('registrar → 403, no token → 401', async () => {
    expect((await initiate(1, registrar)).status).toBe(403);
    expect((await request(app).post('/api/applications/1/payments')).status).toBe(401);
    expect(payRepo.__payments).toHaveLength(0);
  });

  test('invalid application ids → 400', async () => {
    for (const bad of ['abc', '0', '-3', '1.5']) {
      expect((await initiate(bad)).status).toBe(400);
    }
    expect(payRepo.__payments).toHaveLength(0);
  });

  test('missing application → 404', async () => {
    const res = await initiate(999);
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Verify against the Chapa API (authoritative status)
// ---------------------------------------------------------------------------
describe('POST /api/payments/:paymentId/verify', () => {
  test('SUCCESS → 200, confirmed payment, registered application, ONE exact event', async () => {
    await initiate(1); // → payment_pending, payment 1 (refs persisted)
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: payRepo.__payments[0].merchant_reference,
    });

    const res = await verify(1);

    expect(res.status).toBe(200);
    expect(res.body.providerStatus).toBe('SUCCESS');
    expect(res.body.payment).toMatchObject({ id: 1, status: 'confirmed', txId: 'CHAPA-PROC-1' });
    expect(res.body.payment.confirmedAt).toEqual(expect.any(String));
    expect(res.body.application).toMatchObject({ id: 1, status: 'registered' });
    expect(mockVerifyPayment).toHaveBeenCalledWith('scd1-1');

    const rows = appsRepo.__history.filter((h: any) => h.application_id === 1);
    expect(rows).toHaveLength(2); // payment_initiated + payment_confirmed
    expect(rows[1]).toMatchObject({
      from_status: 'payment_pending',
      to_status: 'registered',
      action: 'payment_confirmed',
      actor_id: 1,
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      applicationId: 1,
      userId: 1,
      paymentId: 1,
      amount: 5000,
      txId: 'CHAPA-PROC-1',
      confirmedAt: expect.any(String),
    });
  });

  test('FAILED → 200, failed payment, application back to approved, NO event', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      status: 'FAILED',
      rawStatus: 'FAILED',
      merchantReference: 'scd1-1',
    });

    const res = await verify(1);

    expect(res.status).toBe(200);
    expect(res.body.payment).toMatchObject({ id: 1, status: 'failed' });
    expect(res.body.application).toMatchObject({ id: 1, status: 'approved' });

    const rows = appsRepo.__history.filter((h: any) => h.application_id === 1);
    expect(rows[1]).toMatchObject({
      from_status: 'payment_pending',
      to_status: 'approved',
      action: 'payment_failed',
      actor_id: 1,
    });
    expect(events).toHaveLength(0);
  });

  test('CANCELLED → 200, cancelled payment, application back to approved, NO event', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      status: 'CANCELLED',
      rawStatus: 'CANCELLED',
      merchantReference: 'scd1-1',
    });

    const res = await verify(1);

    expect(res.status).toBe(200);
    expect(res.body.payment).toMatchObject({ id: 1, status: 'cancelled' });
    expect(res.body.application).toMatchObject({ id: 1, status: 'approved' });
    expect(events).toHaveLength(0);
  });

  test('PENDING / AUTH_NEEDED → 200, payment stays pending, changed=false', async () => {
    await initiate(1);
    for (const status of ['PENDING', 'AUTH_NEEDED'] as const) {
      mockVerifyPayment.mockResolvedValue({
        ...successVerification,
        status,
        rawStatus: status,
        merchantReference: 'scd1-1',
      });
      const res = await verify(1);
      expect(res.status).toBe(200);
      expect(res.body.payment.status).toBe('pending');
      expect(res.body.providerStatus).toBe(status);
    }
    expect(payRepo.__payments[0].status).toBe('pending');
    expect(appsRepo.__apps[0].status).toBe('payment_pending');
    expect(events).toHaveLength(0);
  });

  test('amount mismatch → 409, state untouched, no event', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: 'scd1-1',
      amountMinor: 400000, // provider says 4000 ETB, we expect 5000
    });

    const res = await verify(1);

    expect(res.status).toBe(409);
    expect(res.body.error).toContain('amount');
    expect(payRepo.__payments[0].status).toBe('pending');
    expect(appsRepo.__apps[0].status).toBe('payment_pending');
    expect(events).toHaveLength(0);
  });

  test('fee-inclusive amount (500000 + 12500 = 512500) → 200, registered once, one event', async () => {
    // Real Test Mode transaction scd1230-801: Chapa charged the initialized
    // amount PLUS its own service fee and verify reports the GROSS total
    // with the fee itemised — gross − fee === our fee must be accepted.
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      amountMinor: 512500, // gross customer amount (Chapa fee included)
      serviceFeeMinor: 12500, // 512500 − 12500 = 500000 = our initialized fee
    });

    const res = await verify(1);

    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(true);
    expect(res.body.payment.status).toBe('confirmed');
    expect(res.body.application.status).toBe('registered');
    // The local registration fee is never overwritten by the gross total:
    expect(res.body.payment.amount).toBe(5000);
    expect(Number(payRepo.__payments[0].amount)).toBe(5000); // NUMERIC as string
    expect(appsRepo.__apps[0].status).toBe('registered');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ applicationId: 1, paymentId: 1, amount: 5000 });
    const transitions = appsRepo.__history.filter(
      (h: any) => h.application_id === 1 && h.action === 'payment_confirmed',
    );
    expect(transitions).toHaveLength(1);
  });

  test('correct amount with zero service fee → 200, confirmed, one event', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      amountMinor: 500000,
      serviceFeeMinor: 0,
    });

    const res = await verify(1);

    expect(res.status).toBe(200);
    expect(res.body.payment.status).toBe('confirmed');
    expect(res.body.application.status).toBe('registered');
    expect(events).toHaveLength(1);
  });

  test('service fee inconsistent with the gross amount → 409, state untouched, no event', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      amountMinor: 512500,
      serviceFeeMinor: 10000, // 512500 − 10000 = 502500 ≠ 500000 → no tolerance
    });

    const res = await verify(1);

    expect(res.status).toBe(409);
    expect(res.body.error).toContain('amount');
    expect(payRepo.__payments[0].status).toBe('pending');
    expect(appsRepo.__apps[0].status).toBe('payment_pending');
    expect(events).toHaveLength(0);
  });

  test('service fee exceeding the paid amount → 409, state untouched, no event', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      amountMinor: 512500,
      serviceFeeMinor: 600000, // fee > gross → inconsistent provider answer
    });

    const res = await verify(1);

    expect(res.status).toBe(409);
    expect(res.body.error).toContain('service fee');
    expect(payRepo.__payments[0].status).toBe('pending');
    expect(appsRepo.__apps[0].status).toBe('payment_pending');
    expect(events).toHaveLength(0);
  });

  test('failure then retry → second initiation succeeds and can be confirmed', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      status: 'FAILED',
      rawStatus: 'FAILED',
      merchantReference: 'scd1-1',
    });
    await verify(1); // payment 1 failed, app approved

    const retry = await initiate(1);
    expect(retry.status).toBe(201);
    expect(retry.body.payment.id).toBe(2); // new pending row

    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: payRepo.__payments[1].merchant_reference,
    });
    const confirm = await verify(2);
    expect(confirm.status).toBe(200);
    expect(confirm.body.application.status).toBe('registered');
    expect(events).toHaveLength(1);
  });

  test('duplicate verification → second attempt idempotent 200, still one event and one transition', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: 'scd1-1',
    });
    expect((await verify(1)).status).toBe(200);
    const again = await verify(1);

    expect(again.status).toBe(200);
    expect(again.body.payment.status).toBe('confirmed');
    expect(events).toHaveLength(1);
    const transitions = appsRepo.__history.filter(
      (h: any) => h.application_id === 1 && h.action === 'payment_confirmed',
    );
    expect(transitions).toHaveLength(1);
    expect(appsRepo.__apps[0].status).toBe('registered');
  });

  test('conflicting verification after failure → 409, state unchanged, no event', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      status: 'FAILED',
      rawStatus: 'FAILED',
      merchantReference: 'scd1-1',
    });
    await verify(1);

    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: 'scd1-1',
    });
    const res = await verify(1);

    expect(res.status).toBe(409);
    expect(payRepo.__payments[0].status).toBe('failed');
    expect(appsRepo.__apps[0].status).toBe('approved');
    expect(events).toHaveLength(0);
  });

  test('concurrent verifications → exactly one 200 and one 409, one event, one transition', async () => {
    appsRepo.__reset();
    payRepo.__reset();
    const { paymentId } = seedPaymentPending(); // fresh app 1 in payment_pending

    // Hold BOTH requests at the provider call until each has already read
    // the payment as `pending`: whichever applies first claims the fencing
    // lease, the other must lose it (409) instead of double-fulfilling.
    let arrived = 0;
    let releaseBoth: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    mockVerifyPayment.mockImplementation(async () => {
      arrived += 1;
      if (arrived === 2) releaseBoth();
      // Fallback keeps the test from deadlocking if the requests serialise
      // (unref: must not hold the Jest process open after the run).
      await Promise.race([
        gate,
        new Promise((r) => setTimeout(r, 2000).unref()),
      ]);
      return successVerification;
    });

    const [a, b] = await Promise.all([verify(paymentId), verify(paymentId)]);

    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409]);
    expect(events).toHaveLength(1);
    expect(appsRepo.__apps[0].status).toBe('registered');
    const transitions = appsRepo.__history.filter(
      (h: any) => h.application_id === 1 && h.action === 'payment_confirmed',
    );
    expect(transitions).toHaveLength(1);
    expect(payRepo.__payments[0].status).toBe('confirmed');
  });

  test('provider unreachable → 502, state untouched, no event', async () => {
    await initiate(1);
    mockVerifyPayment.mockRejectedValue(new chapa.ChapaUnavailableError('connect timeout'));

    const res = await verify(1);

    expect(res.status).toBe(502);
    expect(payRepo.__payments[0].status).toBe('pending');
    expect(appsRepo.__apps[0].status).toBe('payment_pending');
    expect(events).toHaveLength(0);
  });

  test('missing payment → 404; invalid payment id → 400', async () => {
    expect((await verify(4242)).status).toBe(404);
    expect((await verify('abc')).status).toBe(400);
  });

  test("another student's payment → 404, untouched", async () => {
    await initiate(1);
    const res = await verify(1, otherStudent);
    expect(res.status).toBe(404);
    expect(payRepo.__payments[0].status).toBe('pending');
    expect(mockVerifyPayment).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  test('registrar → 403, no token → 401', async () => {
    await initiate(1);
    expect((await verify(1, registrar)).status).toBe(403);
    expect((await request(app).post('/api/payments/1/verify')).status).toBe(401);
    expect(payRepo.__payments[0].status).toBe('pending');
  });
});

// ---------------------------------------------------------------------------
// Chapa webhook (HMAC-signed, no JWT)
// ---------------------------------------------------------------------------
describe('POST /api/webhooks/chapa', () => {
  const webhookPayload = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      webhook_type: 'payment',
      event: 'payment.success',
      status: 'success',
      mode: 'test',
      merchant_reference: 'scd1-1',
      payment_reference: 'chapa-ref-1',
      amount: '500000',
      currency: 'ETB',
      ...overrides,
    });

  test('valid signature + SUCCESS → 200 processed, confirmed payment, registered, ONE event', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: payRepo.__payments[0].merchant_reference,
    });

    const raw = webhookPayload({
      merchant_reference: payRepo.__payments[0].merchant_reference,
    });
    const res = await webhookSend(raw, sign(raw));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'processed', providerStatus: 'SUCCESS' });
    expect(payRepo.__payments[0].status).toBe('confirmed');
    expect(appsRepo.__apps[0].status).toBe('registered');
    expect(events).toHaveLength(1);
    // The webhook payload itself never moves state — verify was consulted.
    expect(mockVerifyPayment).toHaveBeenCalledWith('scd1-1');
  });

  test('missing signature → 401; invalid signature → 401, state untouched', async () => {
    await initiate(1);
    const raw = webhookPayload();

    expect((await webhookSend(raw, null)).status).toBe(401);
    expect((await webhookSend(raw, 'deadbeef')).status).toBe(401);

    expect(payRepo.__payments[0].status).toBe('pending');
    expect(mockVerifyPayment).not.toHaveBeenCalled(); // never parse unverified data
    expect(events).toHaveLength(0);
  });

  test('webhook secret not configured → 503 (Chapa keeps retrying)', async () => {
    await initiate(1);
    const saved = process.env.CHAPA_WEBHOOK_SECRET;
    delete process.env.CHAPA_WEBHOOK_SECRET;
    try {
      const raw = webhookPayload();
      const res = await webhookSend(raw, sign(raw));
      expect(res.status).toBe(503);
      expect(payRepo.__payments[0].status).toBe('pending');
      expect(mockVerifyPayment).not.toHaveBeenCalled();
    } finally {
      process.env.CHAPA_WEBHOOK_SECRET = saved;
    }
  });

  test('live-mode event → 403, state untouched', async () => {
    await initiate(1);
    const raw = webhookPayload({ mode: 'live' });
    const res = await webhookSend(raw, sign(raw));

    expect(res.status).toBe(403);
    expect(payRepo.__payments[0].status).toBe('pending');
    expect(mockVerifyPayment).not.toHaveBeenCalled();
  });

  test('unknown event type → 200 ignored, verify not called', async () => {
    await initiate(1);
    const raw = webhookPayload({ event: 'payment.refund' });
    const res = await webhookSend(raw, sign(raw));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ignored' });
    expect(mockVerifyPayment).not.toHaveBeenCalled();
    expect(payRepo.__payments[0].status).toBe('pending');
  });

  test('unknown merchant_reference → 404', async () => {
    const raw = webhookPayload({ merchant_reference: 'scd9-999' });
    const res = await webhookSend(raw, sign(raw));
    expect(res.status).toBe(404);
    expect(mockVerifyPayment).not.toHaveBeenCalled();
  });

  test('payload amount mismatch → 400, verify not called', async () => {
    await initiate(1);
    const raw = webhookPayload({ amount: '400000' });
    const res = await webhookSend(raw, sign(raw));

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('amount');
    expect(mockVerifyPayment).not.toHaveBeenCalled();
    expect(payRepo.__payments[0].status).toBe('pending');
  });

  test('payload currency mismatch → 400', async () => {
    await initiate(1);
    const raw = webhookPayload({ currency: 'USD' });
    const res = await webhookSend(raw, sign(raw));

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('currency');
    expect(payRepo.__payments[0].status).toBe('pending');
  });

  test('terminal event not yet confirmed by the API → 503 retryable, state untouched', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      status: 'PENDING',
      rawStatus: 'PENDING',
      merchantReference: 'scd1-1',
    });

    const raw = webhookPayload();
    const res = await webhookSend(raw, sign(raw));

    expect(res.status).toBe(503);
    expect(payRepo.__payments[0].status).toBe('pending');
    expect(events).toHaveLength(0);
  });

  test('provider unreachable → 503 retryable, state untouched', async () => {
    await initiate(1);
    mockVerifyPayment.mockRejectedValue(new chapa.ChapaUnavailableError('connect timeout'));

    const raw = webhookPayload();
    const res = await webhookSend(raw, sign(raw));

    expect(res.status).toBe(503);
    expect(payRepo.__payments[0].status).toBe('pending');
    expect(events).toHaveLength(0);
  });

  test('payment.failed event + FAILED verification → 200, payment failed, application approved', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      status: 'FAILED',
      rawStatus: 'FAILED',
      merchantReference: 'scd1-1',
    });

    const raw = webhookPayload({ event: 'payment.failed', status: 'failed' });
    const res = await webhookSend(raw, sign(raw));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'processed', providerStatus: 'FAILED' });
    expect(payRepo.__payments[0].status).toBe('failed');
    expect(appsRepo.__apps[0].status).toBe('approved');
    expect(events).toHaveLength(0);
  });

  test('payment.auth_needed + AUTH_NEEDED verification → 200, stays pending (resume later)', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      status: 'AUTH_NEEDED',
      rawStatus: 'AUTH_NEEDED',
      merchantReference: 'scd1-1',
    });

    const raw = webhookPayload({ event: 'payment.auth_needed', status: 'auth_needed' });
    const res = await webhookSend(raw, sign(raw));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'acknowledged', providerStatus: 'AUTH_NEEDED' });
    expect(payRepo.__payments[0].status).toBe('pending');
    expect(appsRepo.__apps[0].status).toBe('payment_pending');
    expect(events).toHaveLength(0);
  });

  test('duplicate delivery → 200 acknowledged, still ONE event and one transition', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: 'scd1-1',
    });
    const raw = webhookPayload();

    const first = await webhookSend(raw, sign(raw));
    const second = await webhookSend(raw, sign(raw));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ status: 'acknowledged' });
    expect(events).toHaveLength(1);
    const transitions = appsRepo.__history.filter(
      (h: any) => h.application_id === 1 && h.action === 'payment_confirmed',
    );
    expect(transitions).toHaveLength(1);
    expect(payRepo.__payments[0].status).toBe('confirmed');
    expect(appsRepo.__apps[0].status).toBe('registered');
  });

  test('out-of-order: stale payment.failed webhook AFTER success → 200 acknowledged, nothing reverts', async () => {
    // Success was already applied (registered). A late/failed-event
    // redelivery arrives next — the payload is only a hint: verify still
    // reports SUCCESS, so the acknowledged no-op must not reopen anything.
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: payRepo.__payments[0].merchant_reference,
    });
    const successRaw = webhookPayload({
      merchant_reference: payRepo.__payments[0].merchant_reference,
    });
    expect((await webhookSend(successRaw, sign(successRaw))).status).toBe(200);
    expect(appsRepo.__apps[0].status).toBe('registered');

    const staleRaw = webhookPayload({ event: 'payment.failed', status: 'failed' });
    const res = await webhookSend(staleRaw, sign(staleRaw));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'acknowledged', providerStatus: 'SUCCESS' });
    expect(payRepo.__payments[0].status).toBe('confirmed');
    expect(appsRepo.__apps[0].status).toBe('registered');
    expect(events).toHaveLength(1); // still exactly one payment.confirmed
  });

  test('malformed JSON with a valid signature → 400', async () => {
    const raw = '{"event": "payment.success",';
    const res = await webhookSend(raw, sign(raw));
    expect(res.status).toBe(400);
    expect(mockVerifyPayment).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Payment history
// ---------------------------------------------------------------------------
describe('GET /api/applications/:id/payments', () => {
  test('owner student sees their payment records + the configured fee', async () => {
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: 'scd1-1',
    });
    await verify(1);

    const res = await history(1, student);
    expect(res.status).toBe(200);
    expect(res.body.payments).toHaveLength(1);
    expect(res.body.payments[0]).toMatchObject({
      id: 1,
      applicationId: 1,
      status: 'confirmed',
      amount: 5000,
      currency: 'ETB',
      txId: 'CHAPA-PROC-1',
    });
    expect(res.body.fee).toEqual({ amount: 5000, currency: 'ETB' });
  });

  test("another student → 404 (never sees other students' records)", async () => {
    await initiate(1);
    expect((await history(1, otherStudent)).status).toBe(404);
  });

  test('registrar may view records for an existing application', async () => {
    await initiate(1);
    const res = await history(1, registrar);
    expect(res.status).toBe(200);
    expect(res.body.payments).toHaveLength(1);
  });

  test('registrar on a missing application → 404', async () => {
    expect((await history(999, registrar)).status).toBe(404);
  });

  test('no token → 401; invalid id → 400; empty history → []', async () => {
    expect((await request(app).get('/api/applications/1/payments')).status).toBe(401);
    expect((await history('abc', student)).status).toBe(400);
    const res = await history(1, student); // seeded but never initiated
    expect(res.status).toBe(200);
    expect(res.body.payments).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Persistent payment receipt (GET /api/payments/:paymentId/receipt)
// ---------------------------------------------------------------------------
describe('GET /api/payments/:paymentId/receipt', () => {
  test('owner student gets the confirmed receipt from persisted verified data', async () => {
    const { paymentId, appId } = seedConfirmedPayment();
    const res = await receipt(paymentId, student);

    expect(res.status).toBe(200);
    expect(res.body.receipt).toMatchObject({
      receiptNumber: `SCD-PAY-${paymentId}`,
      status: 'confirmed',
      paymentId,
      applicationId: appId,
      studentName: 'Synthetic Student', // getUserName port (stubbed auth socket)
      programName: 'Software Engineering',
      registrationFee: { amount: 5000, currency: 'ETB' },
      serviceFee: { amount: 125, currency: 'ETB' }, // verified Chapa fee
      totalCharged: { amount: 5125, currency: 'ETB' }, // fee + service fee
      currency: 'ETB',
      paymentMethod: 'telebirr',
      merchantReference: `scd${appId}-${paymentId}`,
      chapaReference: 'HCVi3ZQVq3fd', // actual Chapa ref, distinct from ours
      txId: 'HCVi3ZQVq3fd',
    });
    expect(res.body.receipt.paidAt).toBe('2026-12-20T10:05:00.000Z');
    expect(res.body.receipt.createdAt).toBe('2026-12-20T10:00:00.000Z');
  });

  test('pending payment → real status, no confirmed receipt data', async () => {
    const { paymentId } = seedPaymentPending();
    const res = await receipt(paymentId, student);

    expect(res.status).toBe(200);
    expect(res.body.receipt).toMatchObject({
      status: 'pending',
      paymentId,
      registrationFee: { amount: 5000, currency: 'ETB' },
      paidAt: null,
      totalCharged: null, // never verified → no confirmed receipt
      serviceFee: null,
      chapaReference: 'chapa-ref-seed', // attempt reference kept from initiate
    });
  });

  test('confirmed payment without a stored service fee → total = registration fee', async () => {
    const { paymentId } = seedConfirmedPayment();
    // Historical mock rows never reported a fee (like pre-backfill data).
    const row = payRepo.__payments.find((p: { id: number }) => p.id === paymentId);
    row.service_fee_minor = null;
    row.payment_method = null;

    const res = await receipt(paymentId, student);
    expect(res.status).toBe(200);
    expect(res.body.receipt.registrationFee).toEqual({ amount: 5000, currency: 'ETB' });
    expect(res.body.receipt.serviceFee).toBeNull();
    expect(res.body.receipt.totalCharged).toEqual({ amount: 5000, currency: 'ETB' });
  });

  test('authorization: foreign student → 404, registrar → 200, missing → 404', async () => {
    const { paymentId } = seedConfirmedPayment();

    expect((await receipt(paymentId, otherStudent)).status).toBe(404);
    expect((await receipt(paymentId, registrar)).status).toBe(200);
    expect((await receipt(999999, student)).status).toBe(404);
  });

  test('no token → 401; invalid id → 400', async () => {
    expect((await request(app).get('/api/payments/1/receipt')).status).toBe(401);
    expect((await receipt('abc', student)).status).toBe(400);
    expect((await receipt(0, student)).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Reliability — transactional outbox delivery rules (in-memory repository,
// REAL recovery/dispatcher + REAL EventBus)
// ---------------------------------------------------------------------------
describe('outbox delivery rules', () => {
  test('zero subscribers → event NOT delivered, row stays queued with the reason', async () => {
    unsubscribe(); // no subscriber at all (Notification not implemented yet)
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: 'scd1-1',
    });
    const res = await verify(1);

    expect(res.status).toBe(200); // business writes succeeded regardless
    expect(events).toHaveLength(0);
    const row = payRepo.__outbox[0];
    expect(row).toBeDefined();
    expect(row.event_name).toBe('payment.confirmed');
    expect(row.delivered_at).toBeNull(); // never delivered without subscribers
    expect(row.attempts).toBe(1);
    expect(row.last_error).toBe('no subscribers yet');
    // Delivery required the application sync first (both are set here).
    expect(payRepo.__payments[0].app_synced_at).toEqual(expect.any(Date));
  });

  test('late subscriber → next dispatch delivers the queued event (at-least-once)', async () => {
    unsubscribe();
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: 'scd1-1',
    });
    await verify(1); // queued but undelivered (no subscribers)
    expect(payRepo.__outbox[0].delivered_at).toBeNull();
    // Simulate the retry backoff elapsing (5s → now due).
    payRepo.__outbox[0].next_attempt_at = new Date(0);

    // A subscriber appears later (Notification in a later task) → sweep delivers.
    unsubscribe = eventBus.subscribe('payment.confirmed', (payload) => {
      events.push(payload);
    });
    const delivered = await dispatchOutbox();

    expect(delivered).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      applicationId: 1,
      userId: 1,
      paymentId: 1,
      amount: 5000,
      txId: 'CHAPA-PROC-1',
      confirmedAt: expect.any(String),
    });
    expect(payRepo.__outbox[0].delivered_at).toEqual(expect.any(Date));
  });

  test('no delivery while the payment is NOT application-synced', async () => {
    unsubscribe();
    await initiate(1);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: 'scd1-1',
    });
    await verify(1); // synced + queued, but nobody subscribed
    // Simulate the retry backoff elapsing so the row is due again.
    payRepo.__outbox[0].next_attempt_at = new Date(0);

    // Simulate "finalized but not yet synced": dispatch must skip the row.
    payRepo.__payments[0].app_synced_at = null;
    unsubscribe = eventBus.subscribe('payment.confirmed', (payload) => {
      events.push(payload);
    });
    expect(await dispatchOutbox()).toBe(0);
    expect(events).toHaveLength(0);
    expect(payRepo.__outbox[0].delivered_at).toBeNull();

    // Once synchronized, the same row becomes deliverable.
    payRepo.__payments[0].app_synced_at = new Date();
    expect(await dispatchOutbox()).toBe(1);
    expect(events).toHaveLength(1);
    expect(payRepo.__outbox[0].delivered_at).toEqual(expect.any(Date));
  });
});

// ---------------------------------------------------------------------------
// Reliability — lazy crash recovery on explicit retries (in-memory repo,
// REAL recovery module + REAL Application Management state machine)
// ---------------------------------------------------------------------------
describe('lazy crash recovery', () => {
  test('verify on a finalized payment with a stuck application → 200 but the system heals', async () => {
    await initiate(1); // application → payment_pending, payment 1 pending
    // Simulated crash between the payment finalisation and the application
    // transition: payment final, application still payment_pending, unsynced.
    payRepo.__payments[0].status = 'confirmed';
    payRepo.__payments[0].confirmed_at = new Date();
    payRepo.__payments[0].tx_id = 'CHAPA-PROC-1';
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: 'scd1-1',
    });

    const res = await verify(1);

    // The interrupted transition was finished by lazy recovery, and the
    // matching provider status is an idempotent 200 (no second write).
    expect(res.status).toBe(200);
    expect(res.body.payment.status).toBe('confirmed');
    expect(appsRepo.__apps[0].status).toBe('registered');
    expect(payRepo.__payments[0].app_synced_at).toEqual(expect.any(Date));
    const transitions = appsRepo.__history.filter(
      (h: any) => h.application_id === 1 && h.action === 'payment_confirmed',
    );
    expect(transitions).toHaveLength(1);
  });

  test('initiate on an application stuck in payment_pending → recovery unblocks a retry', async () => {
    await initiate(1); // payment 1 pending, application payment_pending
    // Simulated crash after a FAILED gateway result: payment finalized,
    // transition to approved never ran, nothing synced.
    payRepo.__payments[0].status = 'failed';

    const res = await initiate(1);

    // Recovery first returned the application to `approved` (failed payment
    // target), so the retry was allowed: new pending payment + transition.
    expect(res.status).toBe(201);
    expect(res.body.payment.id).toBe(2);
    expect(appsRepo.__apps[0].status).toBe('payment_pending');
    expect(payRepo.__payments[0].app_synced_at).toEqual(expect.any(Date));
    expect(payRepo.__payments[0].status).toBe('failed');
    expect(events).toHaveLength(0); // failure outcomes never queue an event
  });
});
