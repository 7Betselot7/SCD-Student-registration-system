/**
 * Payment Adapter Component — unit tests (Chapa Test Mode).
 *
 * Mocks the Application Management ports, the payments repository AND the
 * Chapa client (./chapa) — the REAL EventBus, REAL recovery/outbox
 * dispatcher and REAL ./verification fulfilment logic are exercised to verify:
 *   - `payment.confirmed` is queued in the outbox and delivered only after
 *     BOTH writes succeeded (exact payload, NO event on any failure path),
 *   - the fencing-token lease (claim → finalize → settle → sync),
 *   - compensation for partial failures and lazy crash recovery on the
 *     non-pending / payment_pending 409 paths,
 *   - initiate: approved-only gate, idempotent attempt refs, hosted-checkout
 *     open, definite vs ambiguous provider failures, resume semantics,
 *   - verify: authoritative provider status applied exactly once, data
 *     mismatch rejection, idempotent final payments.
 */
import { eventBus } from '../src/core/eventBus';
import { AppError } from '../src/core/errors';
import { config } from '../src/core/config';
import * as applications from '../src/components/applications';
import * as repository from '../src/components/payments/repository';
import * as chapa from '../src/components/payments/chapa';
import type { OutboxRow } from '../src/components/payments/types';
import { initiate, list, verify, STALE_PENDING_MINUTES } from '../src/components/payments/service';

jest.mock('../src/components/applications', () => ({
  assertOwnership: jest.fn(),
  getById: jest.fn(),
  changeStatus: jest.fn(),
}));

jest.mock('../src/components/payments/repository', () => ({
  createPending: jest.fn(),
  findById: jest.fn(),
  listByApplication: jest.fn(),
  findPendingByApplication: jest.fn(),
  findByMerchantReference: jest.fn(),
  attachProviderRefs: jest.fn(),
  listPendingReconciliationCandidates: jest.fn(),
  claimPendingOperation: jest.fn(),
  claimRecoveryOperation: jest.fn(),
  finalizeWithOutbox: jest.fn(),
  compensate: jest.fn(),
  failFromPending: jest.fn(),
  markSynced: jest.fn(),
  releaseLease: jest.fn(),
  failStalePending: jest.fn(),
  listRecoveryCandidates: jest.fn(),
  markRecoveryIssue: jest.fn(),
  listOutboxCandidates: jest.fn(),
  claimOutboxDelivery: jest.fn(),
  markOutboxDelivered: jest.fn(),
  markOutboxRetry: jest.fn(),
}));

// Real classes (errors, toMinorUnits) + mocked network boundaries.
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

const mockAssertOwnership = applications.assertOwnership as jest.MockedFunction<
  typeof applications.assertOwnership
>;
const mockGetById = applications.getById as jest.MockedFunction<typeof applications.getById>;
const mockChangeStatus = applications.changeStatus as jest.MockedFunction<
  typeof applications.changeStatus
>;
const mockCreatePending = repository.createPending as jest.MockedFunction<
  typeof repository.createPending
>;
const mockFindById = repository.findById as jest.MockedFunction<typeof repository.findById>;
const mockListByApplication = repository.listByApplication as jest.MockedFunction<
  typeof repository.listByApplication
>;
const mockFindPending = repository.findPendingByApplication as jest.MockedFunction<
  typeof repository.findPendingByApplication
>;
const mockAttachRefs = repository.attachProviderRefs as jest.MockedFunction<
  typeof repository.attachProviderRefs
>;
const mockClaimPending = repository.claimPendingOperation as jest.MockedFunction<
  typeof repository.claimPendingOperation
>;
const mockClaimRecovery = repository.claimRecoveryOperation as jest.MockedFunction<
  typeof repository.claimRecoveryOperation
>;
const mockFinalize = repository.finalizeWithOutbox as jest.MockedFunction<
  typeof repository.finalizeWithOutbox
>;
const mockCompensate = repository.compensate as jest.MockedFunction<
  typeof repository.compensate
>;
const mockFailFromPending = repository.failFromPending as jest.MockedFunction<
  typeof repository.failFromPending
>;
const mockMarkSynced = repository.markSynced as jest.MockedFunction<typeof repository.markSynced>;
const mockReleaseLease = repository.releaseLease as jest.MockedFunction<
  typeof repository.releaseLease
>;
const mockFailStalePending = repository.failStalePending as jest.MockedFunction<
  typeof repository.failStalePending
>;
const mockListRecoveryCandidates = repository.listRecoveryCandidates as jest.MockedFunction<
  typeof repository.listRecoveryCandidates
>;
const mockMarkRecoveryIssue = repository.markRecoveryIssue as jest.MockedFunction<
  typeof repository.markRecoveryIssue
>;
const mockListOutboxCandidates = repository.listOutboxCandidates as jest.MockedFunction<
  typeof repository.listOutboxCandidates
>;
const mockClaimOutboxDelivery = repository.claimOutboxDelivery as jest.MockedFunction<
  typeof repository.claimOutboxDelivery
>;
const mockMarkOutboxDelivered = repository.markOutboxDelivered as jest.MockedFunction<
  typeof repository.markOutboxDelivered
>;
const mockMarkOutboxRetry = repository.markOutboxRetry as jest.MockedFunction<
  typeof repository.markOutboxRetry
>;
const mockAssertChapaConfigured = chapa.assertChapaConfigured as jest.MockedFunction<
  typeof chapa.assertChapaConfigured
>;
const mockInitializeHosted = chapa.initializeHosted as jest.MockedFunction<
  typeof chapa.initializeHosted
>;
const mockVerifyPayment = chapa.verifyPayment as jest.MockedFunction<typeof chapa.verifyPayment>;

type ConfirmedPayload = {
  applicationId: number;
  userId: number;
  paymentId: number;
  amount: number;
  txId: string;
  confirmedAt: string;
};

let events: ConfirmedPayload[] = [];
let unsubscribe: () => void = () => undefined;

/** In-memory outbox used by the finalize/dispatch mocks (armed below). */
let outboxRows: OutboxRow[] = [];

/**
 * Mutable row returned by attachProviderRefs — mirrors the real conditional
 * UPDATE (patch applied while the token is held).
 */
let attachedRow: Record<string, any>;

const approvedApp = { id: 5, student_id: 42, status: 'approved' } as any;
const pendingApp = { id: 5, student_id: 42, status: 'payment_pending' } as any;
const registeredApp = { id: 5, student_id: 42, status: 'registered' } as any;
const approvedAgainApp = { id: 5, student_id: 42, status: 'approved' } as any;

const LEASE = 'lease-token-1';

const pendingPayment = {
  id: 77,
  application_id: 5,
  amount: '5000.00', // NUMERIC arrives as a string from pg
  currency: 'ETB',
  status: 'pending',
  tx_id: null, // Chapa attempts carry no tx until confirmed
  created_at: new Date('2026-12-17T10:00:00.000Z'),
  confirmed_at: null,
  app_synced_at: null,
  recovery_token: LEASE,
  recovery_lease_until: new Date('2026-12-17T10:10:00.000Z'),
  merchant_reference: 'scd5-77',
  idempotency_key: 'idem-key-77',
  checkout_url: null,
  chapa_reference: null,
} as any;

/** A pending attempt that already reached Chapa (checkout URL stored). */
const pendingAttempt = {
  ...pendingPayment,
  checkout_url: 'https://checkout.chapa.test/abc',
  chapa_reference: 'chapa-ref-77',
} as any;

const confirmedPayment = {
  ...pendingAttempt,
  status: 'confirmed',
  tx_id: 'CHAPA-PROC-123',
  confirmed_at: new Date('2026-12-17T10:05:00.000Z'),
} as any;

const successVerification = {
  status: 'SUCCESS' as const,
  rawStatus: 'SUCCESS',
  amountMinor: 500000,
  currency: 'ETB',
  merchantReference: 'scd5-77',
  processorReference: 'CHAPA-PROC-123',
  checkoutUrl: null,
};

const pendingVerification = {
  status: 'PENDING' as const,
  rawStatus: 'PENDING',
  amountMinor: 500000,
  currency: 'ETB',
  merchantReference: 'scd5-77',
  processorReference: null,
  checkoutUrl: null,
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

/**
 * Wire the outbox plumbing so the REAL dispatchOutbox() inside verify()
 * can deliver `payment.confirmed` to real EventBus subscribers: finalize
 * pushes a row (payload via the real buildPayload callback), candidates
 * return undelivered rows, claim/delivered mutate them.
 */
function armOutboxDelivery(): void {
  mockFinalize.mockImplementation(async (id, token, next, buildPayload) => {
    const row = {
      ...pendingPayment,
      status: next,
      recovery_token: token,
      tx_id: 'CHAPA-PROC-123',
      confirmed_at: next === 'confirmed' ? new Date('2026-12-17T10:05:00.000Z') : null,
    };
    if (next === 'confirmed') {
      outboxRows.push({
        id: outboxRows.length + 1,
        payment_id: id,
        event_name: 'payment.confirmed',
        payload: buildPayload(row),
        delivered_at: null,
        attempts: 0,
        last_error: null,
        next_attempt_at: new Date(0),
        delivery_lease_until: null,
        delivery_token: null,
        created_at: new Date(),
      });
    }
    return row;
  });
  mockListOutboxCandidates.mockImplementation(async () =>
    outboxRows.filter((row) => !row.delivered_at),
  );
  mockClaimOutboxDelivery.mockImplementation(async (id: number) => {
    const row = outboxRows.find((r) => r.id === id && !r.delivered_at);
    if (!row) return null;
    row.attempts += 1;
    row.delivery_token = 'delivery-token';
    return { ...row };
  });
  mockMarkOutboxDelivered.mockImplementation(async (id: number, token: string) => {
    const row = outboxRows.find((r) => r.id === id && r.delivery_token === token);
    if (!row) return false;
    row.delivered_at = new Date();
    row.delivery_token = null;
    return true;
  });
  mockMarkOutboxRetry.mockImplementation(
    async (id: number, token: string, error: string) => {
      const row = outboxRows.find((r) => r.id === id && r.delivery_token === token);
      if (!row) return false;
      row.last_error = error;
      row.delivery_token = null;
      return true;
    },
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  events = [];
  outboxRows = [];
  attachedRow = { ...pendingPayment };
  unsubscribe = eventBus.subscribe('payment.confirmed', (payload) => {
    events.push(payload);
  });

  // Safe defaults: recovery/outbox are no-ops unless a test arms them.
  mockAssertChapaConfigured.mockImplementation(() => undefined);
  mockFailStalePending.mockResolvedValue(0);
  mockFindPending.mockResolvedValue(null);
  mockFindById.mockResolvedValue(pendingPayment);
  mockListRecoveryCandidates.mockResolvedValue([]);
  mockClaimRecovery.mockResolvedValue(null);
  mockMarkSynced.mockResolvedValue(true);
  mockReleaseLease.mockResolvedValue(true);
  mockCompensate.mockResolvedValue(null);
  mockFailFromPending.mockResolvedValue(null);
  mockMarkRecoveryIssue.mockResolvedValue(true);
  mockListOutboxCandidates.mockResolvedValue([]);
  mockAttachRefs.mockImplementation(async (_id, token, patch) => {
    const row = attachedRow as unknown as Record<string, unknown>;
    for (const [key, column] of Object.entries(PATCH_COLUMNS)) {
      const value = (patch as Record<string, unknown>)[key];
      if (value !== undefined) row[column] = value;
    }
    (row as Record<string, any>).recovery_token = token;
    return { ...(attachedRow as unknown as import('../src/components/payments/types').PaymentRow) };
  });
  mockInitializeHosted.mockResolvedValue({
    checkoutUrl: 'https://checkout.chapa.test/abc',
    reference: 'chapa-ref-77',
  });
  armOutboxDelivery();
});

afterEach(() => unsubscribe());

// ---------------------------------------------------------------------------
// initiate — success, gates, Chapa failures, resume
// ---------------------------------------------------------------------------
describe('initiate', () => {
  test('approved application → attempt refs + hosted checkout, payment_pending transition, no event', async () => {
    mockAssertOwnership.mockResolvedValue(approvedApp);
    mockCreatePending.mockResolvedValue(pendingPayment);
    mockChangeStatus.mockResolvedValue(pendingApp);

    const result = await initiate(5, 42);

    // Fee comes from server configuration — never from a client; Chapa
    // attempts are created WITHOUT a tx id (set when confirmed).
    expect(mockCreatePending).toHaveBeenCalledWith({
      applicationId: 5,
      amount: config.paymentFeeAmount,
      currency: config.paymentFeeCurrency,
    });
    expect(mockFailStalePending).toHaveBeenCalledWith(5, STALE_PENDING_MINUTES);

    // Idempotent attempt refs are persisted BEFORE the provider is called.
    expect(mockAttachRefs).toHaveBeenCalledWith(77, LEASE, {
      merchantReference: 'scd5-77',
      idempotencyKey: expect.any(String),
    });
    expect(mockChangeStatus).toHaveBeenCalledWith(5, 'payment_pending', undefined, 42);
    expect(mockInitializeHosted).toHaveBeenCalledWith({
      amountMinor: 500000, // 5000 ETB → minor units, never the client's number
      currency: 'ETB',
      merchantReference: 'scd5-77',
      idempotencyKey: expect.any(String),
      returnUrl: expect.stringContaining('payment=77'),
    });
    // Checkout URL persisted while the lease is still held, then released.
    expect(mockAttachRefs).toHaveBeenCalledWith(77, LEASE, {
      checkoutUrl: 'https://checkout.chapa.test/abc',
      chapaReference: 'chapa-ref-77',
    });
    expect(mockReleaseLease).toHaveBeenCalledWith(77, LEASE);

    expect(result.payment).toMatchObject({
      id: 77,
      applicationId: 5,
      status: 'pending',
      amount: 5000,
      currency: 'ETB',
      txId: null,
      checkoutUrl: 'https://checkout.chapa.test/abc',
    });
    expect(result.application).toBe(pendingApp);
    expect(events).toHaveLength(0); // initiation publishes nothing
  });

  test('missing Test-Mode configuration → 503 before ANY local write', async () => {
    mockAssertOwnership.mockResolvedValue(approvedApp);
    mockAssertChapaConfigured.mockImplementation(() => {
      throw new AppError('CHAPA_PRIVATE_KEY is not set.', 503);
    });

    await expect(initiate(5, 42)).rejects.toMatchObject({ statusCode: 503 });
    expect(mockCreatePending).not.toHaveBeenCalled();
    expect(mockChangeStatus).not.toHaveBeenCalled();
    expect(mockInitializeHosted).not.toHaveBeenCalled();
  });

  test('REAL configuration gate: missing or non-https CHAPA_RETURN_URL → 503, sweep unaffected', () => {
    // The suite mocks assertChapaConfigured — exercise the REAL gate so a
    // plain-http localhost return URL can never slip into a Chapa redirect.
    const actual = jest.requireActual<typeof import('../src/components/payments/chapa')>(
      '../src/components/payments/chapa',
    );
    const original = process.env.CHAPA_RETURN_URL;
    try {
      process.env.CHAPA_RETURN_URL = 'http://localhost:8080/#/payment-return';
      expect(() => actual.assertChapaConfigured()).toThrow(/https:\/\//);
      // The reconciliation sweep needs NO return URL — it must keep running:
      expect(actual.isChapaConfigured()).toBe(true);

      process.env.CHAPA_RETURN_URL = '';
      expect(() => actual.assertChapaConfigured()).toThrow(/CHAPA_RETURN_URL/);
      expect(actual.isChapaConfigured()).toBe(true);
    } finally {
      process.env.CHAPA_RETURN_URL = original;
    }
    // Restored https test fixture → gate passes:
    expect(() => actual.assertChapaConfigured()).not.toThrow();
  });

  test('amount and currency always come from server config, never client input', async () => {
    mockAssertOwnership.mockResolvedValue(approvedApp);
    mockCreatePending.mockResolvedValue(pendingPayment);
    mockChangeStatus.mockResolvedValue(pendingApp);

    // The initiate HTTP body never reaches the service at all (routes ignore
    // it) — the service derives everything from config + path ownership.
    const result = await initiate(5, 42);

    expect(mockCreatePending).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: config.paymentFeeAmount,
        currency: config.paymentFeeCurrency,
      }),
    );
    expect(result.payment).toMatchObject({
      applicationId: 5,
      status: 'pending',
      amount: config.paymentFeeAmount,
      currency: config.paymentFeeCurrency,
      txId: null,
    });
  });

  test('every non-approved status without a resumable attempt → 409, no payment created', async () => {
    const statuses = ['draft', 'submitted', 'needs_adjustment', 'rejected', 'payment_pending', 'registered'];
    for (const status of statuses) {
      mockAssertOwnership.mockResolvedValue({ ...approvedApp, status } as any);
      await expect(initiate(5, 42)).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining(status),
      });
      expect(mockCreatePending).not.toHaveBeenCalled();
      expect(mockChangeStatus).not.toHaveBeenCalled();
    }
    expect(mockCreatePending).toHaveBeenCalledTimes(0);
  });

  test('payment_pending + incomplete attempt (no checkout URL) → resumes the SAME refs', async () => {
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockFindPending.mockResolvedValue({ ...pendingPayment, checkout_url: null });
    mockClaimPending.mockResolvedValue(LEASE);

    const result = await initiate(5, 42);

    expect(mockCreatePending).not.toHaveBeenCalled(); // same attempt, no new row
    expect(mockChangeStatus).not.toHaveBeenCalled(); // already payment_pending
    expect(mockInitializeHosted).toHaveBeenCalledWith(
      expect.objectContaining({
        merchantReference: 'scd5-77',
        idempotencyKey: 'idem-key-77', // REUSED verbatim → Chapa deduplicates
      }),
    );
    expect(result.payment.checkoutUrl).toBe('https://checkout.chapa.test/abc');
    expect(mockReleaseLease).toHaveBeenCalledWith(77, LEASE);
    expect(events).toHaveLength(0);
  });

  test('payment_pending + attempt WITH checkout URL → 409, nothing claimed', async () => {
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockFindPending.mockResolvedValue(pendingAttempt);

    await expect(initiate(5, 42)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('already in progress'),
    });
    expect(mockClaimPending).not.toHaveBeenCalled();
    expect(mockInitializeHosted).not.toHaveBeenCalled();
  });

  test('approved + fresh incomplete attempt → resumes it AND completes the transition', async () => {
    mockAssertOwnership.mockResolvedValue(approvedApp);
    mockFindPending.mockResolvedValue({ ...pendingPayment, checkout_url: null });
    mockClaimPending.mockResolvedValue(LEASE);
    mockChangeStatus.mockResolvedValue(pendingApp);

    const result = await initiate(5, 42);

    expect(mockCreatePending).not.toHaveBeenCalled();
    expect(mockChangeStatus).toHaveBeenCalledWith(5, 'payment_pending', undefined, 42);
    expect(mockInitializeHosted).toHaveBeenCalled();
    expect(result.payment.status).toBe('pending');
    expect(events).toHaveLength(0);
  });

  test('approved + active attempt WITH checkout URL → 409 even before create', async () => {
    mockAssertOwnership.mockResolvedValue(approvedApp);
    mockFindPending.mockResolvedValue(pendingAttempt);

    await expect(initiate(5, 42)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('already pending'),
    });
    expect(mockCreatePending).not.toHaveBeenCalled();
    expect(mockChangeStatus).not.toHaveBeenCalled();
  });

  test('definite provider rejection → attempt failed, application reopened, 502', async () => {
    mockAssertOwnership.mockResolvedValue(approvedApp);
    mockCreatePending.mockResolvedValue(pendingPayment);
    mockChangeStatus
      .mockResolvedValueOnce(pendingApp)
      .mockResolvedValueOnce(approvedAgainApp);
    mockInitializeHosted.mockRejectedValue(
      new chapa.ChapaRejectionError('amount is below minimum', 400),
    );

    await expect(initiate(5, 42)).rejects.toMatchObject({
      statusCode: 502,
      message: expect.stringContaining('refused'),
    });

    expect(mockFailFromPending).toHaveBeenCalledWith(77, LEASE);
    expect(mockChangeStatus).toHaveBeenNthCalledWith(2, 5, 'approved', undefined, 42);
    expect(mockReleaseLease).toHaveBeenCalledWith(77, LEASE);
    expect(events).toHaveLength(0);
  });

  test('ambiguous provider failure (timeout) → payment STAYS pending, 502 says retry', async () => {
    mockAssertOwnership.mockResolvedValue(approvedApp);
    mockCreatePending.mockResolvedValue(pendingPayment);
    mockChangeStatus.mockResolvedValue(pendingApp);
    mockInitializeHosted.mockRejectedValue(new chapa.ChapaUnavailableError('request timed out'));

    await expect(initiate(5, 42)).rejects.toMatchObject({
      statusCode: 502,
      message: expect.stringContaining('resume'),
    });

    expect(mockFailFromPending).not.toHaveBeenCalled(); // never fail on ambiguity
    expect(mockChangeStatus).toHaveBeenCalledTimes(1); // stays payment_pending
    expect(mockReleaseLease).toHaveBeenCalledWith(77, LEASE);
    expect(events).toHaveLength(0);
  });

  test('every non-approved status → 409 (regression guard on the gate)', async () => {
    mockAssertOwnership.mockResolvedValue({ ...approvedApp, status: 'rejected' } as any);
    await expect(initiate(5, 42)).rejects.toMatchObject({ statusCode: 409 });
  });

  test('missing or not-owned application → 404 from assertOwnership', async () => {
    mockAssertOwnership.mockRejectedValue(new AppError('Application not found', 404));

    await expect(initiate(5, 42)).rejects.toMatchObject({ statusCode: 404 });
    expect(mockCreatePending).not.toHaveBeenCalled();
  });

  test('concurrent initiation (unique violation 23505) → 409, no transition', async () => {
    mockAssertOwnership.mockResolvedValue(approvedApp);
    const uniqueErr = Object.assign(new Error('duplicate key'), { code: '23505' });
    mockCreatePending.mockRejectedValue(uniqueErr);

    await expect(initiate(5, 42)).rejects.toMatchObject({
      statusCode: 409,
      message: 'A payment is already pending for this application',
    });
    expect(mockChangeStatus).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  test('database failure on insert → original error propagates, no transition', async () => {
    mockAssertOwnership.mockResolvedValue(approvedApp);
    const dbErr = new Error('connection terminated');
    mockCreatePending.mockRejectedValue(dbErr);

    await expect(initiate(5, 42)).rejects.toBe(dbErr);
    expect(mockChangeStatus).not.toHaveBeenCalled();
  });

  test('application transition fails → payment failed via failFromPending (fenced), original error rethrown', async () => {
    mockAssertOwnership.mockResolvedValue(approvedApp);
    mockCreatePending.mockResolvedValue(pendingPayment);
    const conflict = new AppError('Application was modified by another request', 409);
    mockChangeStatus.mockRejectedValue(conflict);

    await expect(initiate(5, 42)).rejects.toBe(conflict);

    // Token-fenced compensation targets ONLY the row we just created.
    expect(mockFailFromPending).toHaveBeenCalledWith(77, LEASE);
    expect(mockInitializeHosted).not.toHaveBeenCalled(); // no provider call after failure
    expect(events).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// verify — authoritative provider status applied exactly once
// ---------------------------------------------------------------------------
describe('verify', () => {
  test('SUCCESS → confirmed payment, application registered, ONE exact event via outbox', async () => {
    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockResolvedValue(successVerification);
    mockClaimPending.mockResolvedValue(LEASE);
    mockChangeStatus.mockResolvedValue(registeredApp);

    const result = await verify(77, 42);

    expect(mockVerifyPayment).toHaveBeenCalledWith('scd5-77');
    expect(mockClaimPending).toHaveBeenCalledWith(77);
    expect(mockFinalize).toHaveBeenCalledWith(
      77,
      LEASE,
      'confirmed',
      expect.any(Function),
    );
    // Provider reference persisted while leased → feeds the event payload.
    // (chapa_reference was already stored at init, so only tx_id is added.)
    expect(mockAttachRefs).toHaveBeenCalledWith(77, LEASE, {
      txId: 'CHAPA-PROC-123',
    });
    expect(mockChangeStatus).toHaveBeenCalledWith(5, 'registered', undefined, 42);
    expect(mockMarkSynced).toHaveBeenCalledWith(77, LEASE);
    expect(result.payment).toMatchObject({ id: 77, status: 'confirmed', txId: 'CHAPA-PROC-123' });
    expect(result.application).toBe(registeredApp);
    expect(result.providerStatus).toBe('SUCCESS');
    expect(result.changed).toBe(true);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      applicationId: 5,
      userId: 42,
      paymentId: 77,
      amount: 5000, // NUMERIC string → number for the EventMap contract
      txId: 'CHAPA-PROC-123',
      confirmedAt: new Date('2026-12-17T10:05:00.000Z').toISOString(),
    });
    expect(outboxRows[0]).toMatchObject({ delivered_at: expect.any(Date) });
  });

  test('FAILED → payment failed, application back to approved, NO event', async () => {
    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      status: 'FAILED',
      rawStatus: 'FAILED',
    });
    mockClaimPending.mockResolvedValue(LEASE);
    mockChangeStatus.mockResolvedValue(approvedAgainApp);

    const result = await verify(77, 42);

    expect(mockFinalize).toHaveBeenCalledWith(77, LEASE, 'failed', expect.any(Function));
    expect(mockChangeStatus).toHaveBeenCalledWith(5, 'approved', undefined, 42);
    expect(mockMarkSynced).toHaveBeenCalledWith(77, LEASE);
    expect(result.payment.status).toBe('failed');
    expect(result.application.status).toBe('approved');
    expect(outboxRows).toHaveLength(0); // failure never queues an event
    expect(events).toHaveLength(0);
  });

  test('CANCELLED → payment cancelled, application back to approved, NO event', async () => {
    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      status: 'CANCELLED',
      rawStatus: 'CANCELLED',
    });
    mockClaimPending.mockResolvedValue(LEASE);
    mockChangeStatus.mockResolvedValue(approvedAgainApp);

    const result = await verify(77, 42);

    expect(mockFinalize).toHaveBeenCalledWith(77, LEASE, 'cancelled', expect.any(Function));
    expect(result.payment.status).toBe('cancelled');
    expect(result.application.status).toBe('approved');
    expect(events).toHaveLength(0);
  });

  test('PENDING / AUTH_NEEDED → payment untouched, no claim, changed=false', async () => {
    for (const status of ['PENDING', 'AUTH_NEEDED'] as const) {
      mockFindById.mockResolvedValue(pendingAttempt);
      mockAssertOwnership.mockResolvedValue(pendingApp);
      mockGetById.mockResolvedValue(pendingApp);
      mockVerifyPayment.mockResolvedValue({ ...pendingVerification, status, rawStatus: status });

      const result = await verify(77, 42);

      expect(result.changed).toBe(false);
      expect(result.payment.status).toBe('pending');
      expect(result.providerStatus).toBe(status);
      expect(mockClaimPending).not.toHaveBeenCalled();
      expect(mockFinalize).not.toHaveBeenCalled();
      expect(events).toHaveLength(0);
    }
  });

  test('amount mismatch → 409, state untouched, no claim', async () => {
    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockResolvedValue({ ...successVerification, amountMinor: 400000 });

    await expect(verify(77, 42)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('amount'),
    });
    expect(mockClaimPending).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  test('negative service fee → 409, state untouched, no claim', async () => {
    // Fee sanity applies even when the amount itself matches exactly.
    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockResolvedValue({ ...successVerification, serviceFeeMinor: -12500 });

    await expect(verify(77, 42)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('service fee'),
    });
    expect(mockClaimPending).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  test('non-integer service fee → 409, state untouched, no claim', async () => {
    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockResolvedValue({ ...successVerification, serviceFeeMinor: 12500.5 });

    await expect(verify(77, 42)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('service fee'),
    });
    expect(mockClaimPending).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  test('merchant-reference mismatch → 409, state untouched', async () => {
    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      merchantReference: 'scd5-999',
    });

    await expect(verify(77, 42)).rejects.toMatchObject({ statusCode: 409 });
    expect(mockClaimPending).not.toHaveBeenCalled();
  });

  test('currency mismatch → 409, state untouched', async () => {
    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockResolvedValue({ ...successVerification, currency: 'USD' });

    await expect(verify(77, 42)).rejects.toMatchObject({ statusCode: 409 });
    expect(mockClaimPending).not.toHaveBeenCalled();
  });

  test('NOT_FOUND (reference unknown to Chapa) → stays pending, changed=false', async () => {
    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockResolvedValue({
      ...successVerification,
      status: 'NOT_FOUND',
      rawStatus: 'NOT_FOUND',
      amountMinor: null,
      currency: null,
      processorReference: null,
    });

    const result = await verify(77, 42);

    expect(result.changed).toBe(false);
    expect(result.payment.status).toBe('pending');
    expect(mockClaimPending).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  test('provider unreachable → 502 retryable, state untouched', async () => {
    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockRejectedValue(new chapa.ChapaUnavailableError('connect timeout'));

    await expect(verify(77, 42)).rejects.toMatchObject({ statusCode: 502 });
    expect(mockClaimPending).not.toHaveBeenCalled();
    expect(mockGetById).not.toHaveBeenCalled();
  });

  test('already confirmed payment + matching SUCCESS → idempotent no-op, no second event', async () => {
    mockFindById.mockResolvedValue(confirmedPayment);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(registeredApp);
    mockVerifyPayment.mockResolvedValue(successVerification);
    mockClaimRecovery.mockResolvedValue(null); // lazy recovery: nothing to finish

    const result = await verify(77, 42);

    expect(result.changed).toBe(false);
    expect(result.payment.status).toBe('confirmed');
    expect(mockClaimPending).not.toHaveBeenCalled();
    expect(mockFinalize).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  test('already FAILED payment + provider SUCCESS → 409 conflict, no overwrite', async () => {
    mockFindById.mockResolvedValue({ ...confirmedPayment, status: 'failed', tx_id: null });
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(approvedAgainApp);
    mockVerifyPayment.mockResolvedValue(successVerification);
    mockClaimRecovery.mockResolvedValue(null);

    await expect(verify(77, 42)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('manual review'),
    });
    expect(mockClaimPending).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  test('historical payment without Chapa refs → recorded state, no provider call', async () => {
    const historical = { ...pendingPayment, merchant_reference: null, status: 'confirmed', tx_id: 'MOCK-TX-old' };
    mockFindById.mockResolvedValue(historical);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(registeredApp);
    mockClaimRecovery.mockResolvedValue(null);

    const result = await verify(77, 42);

    expect(mockVerifyPayment).not.toHaveBeenCalled();
    expect(result.payment.txId).toBe('MOCK-TX-old');
    expect(result.providerStatus).toBe('CONFIRMED');
    expect(result.changed).toBe(false);
  });

  test('historical PENDING payment without Chapa refs → 409', async () => {
    mockFindById.mockResolvedValue({ ...pendingPayment, merchant_reference: null });
    mockAssertOwnership.mockResolvedValue(pendingApp);

    await expect(verify(77, 42)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('not initialized'),
    });
    expect(mockVerifyPayment).not.toHaveBeenCalled();
  });

  test('missing payment → 404; another student → 404, no provider call', async () => {
    mockFindById.mockResolvedValue(null);
    await expect(verify(77, 42)).rejects.toMatchObject({ statusCode: 404 });

    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockRejectedValue(new AppError('Application not found', 404));
    await expect(verify(77, 99)).rejects.toMatchObject({ statusCode: 404 });
    expect(mockVerifyPayment).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  test('claim lost to a concurrent worker (lease held) → 409, no finalize, no event', async () => {
    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockResolvedValue(successVerification);
    mockClaimPending.mockResolvedValue(null); // someone else holds the lease

    await expect(verify(77, 42)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('already'),
    });
    expect(mockFinalize).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  test('finalize conditional UPDATE matched nothing → 409, no transition, no event', async () => {
    mockFindById.mockResolvedValue(pendingAttempt);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockResolvedValue(successVerification);
    mockClaimPending.mockResolvedValue(LEASE);
    mockFinalize.mockResolvedValue(null); // status/token guard failed

    await expect(verify(77, 42)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('already processed'),
    });
    expect(mockChangeStatus).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  test('application transition fails after confirm → payment compensated, NO event', async () => {
    const confirmedRow = { ...confirmedPayment, recovery_token: LEASE, app_synced_at: null };
    mockFindById
      .mockResolvedValueOnce(pendingAttempt) // initial load
      .mockResolvedValue(confirmedRow); // settle re-reads
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById.mockResolvedValue(pendingApp);
    mockVerifyPayment.mockResolvedValue(successVerification);
    mockClaimPending.mockResolvedValue(LEASE);
    mockFinalize.mockResolvedValue(confirmedRow);
    const conflict = new AppError('Invalid status transition', 409);
    mockChangeStatus.mockRejectedValue(conflict);
    mockCompensate.mockResolvedValue(pendingPayment);

    await expect(verify(77, 42)).rejects.toBe(conflict);

    expect(mockCompensate).toHaveBeenCalledWith(77, LEASE, 'confirmed');
    expect(mockMarkSynced).not.toHaveBeenCalled();
    expect(events).toHaveLength(0); // dispatched only after BOTH writes
  });

  test('transition failed but application already at target (concurrent worker) → success, event delivered', async () => {
    const confirmedRow = { ...confirmedPayment, recovery_token: LEASE, app_synced_at: null };
    mockFindById
      .mockResolvedValueOnce(pendingAttempt)
      .mockResolvedValue(confirmedRow);
    mockAssertOwnership.mockResolvedValue(pendingApp);
    mockGetById
      .mockResolvedValueOnce(pendingApp) // applyVerification's application read
      .mockResolvedValue(registeredApp); // settle re-read + fresh reads show target
    mockVerifyPayment.mockResolvedValue(successVerification);
    mockClaimPending.mockResolvedValue(LEASE);
    // NOTE: mockFinalize keeps the armed implementation so the outbox row
    // is created — the event must still be delivered on this success path.
    mockChangeStatus.mockRejectedValue(new AppError('Invalid status transition', 409));
    mockMarkSynced.mockResolvedValue(true);

    const result = await verify(77, 42);

    expect(mockCompensate).not.toHaveBeenCalled(); // never revert a reached target
    expect(mockMarkSynced).toHaveBeenCalledWith(77, LEASE);
    expect(result.payment.status).toBe('confirmed');
    expect(result.application.status).toBe('registered');
    expect(events).toHaveLength(1); // both writes effectively succeeded
  });
});

// ---------------------------------------------------------------------------
// list — history access rules
// ---------------------------------------------------------------------------
describe('list', () => {
  test('student → ownership checked via assertOwnership, rows mapped to safe DTOs', async () => {
    mockAssertOwnership.mockResolvedValue(approvedApp);
    mockListByApplication.mockResolvedValue([pendingAttempt, confirmedPayment]);

    const payments = await list(5, 42, 'student');

    expect(mockAssertOwnership).toHaveBeenCalledWith(5, 42);
    expect(mockGetById).not.toHaveBeenCalled();
    expect(payments).toEqual([
      {
        id: 77,
        applicationId: 5,
        amount: 5000,
        currency: 'ETB',
        status: 'pending',
        txId: null,
        createdAt: new Date('2026-12-17T10:00:00.000Z').toISOString(),
        confirmedAt: null,
        checkoutUrl: 'https://checkout.chapa.test/abc',
      },
      {
        id: 77,
        applicationId: 5,
        amount: 5000,
        currency: 'ETB',
        status: 'confirmed',
        txId: 'CHAPA-PROC-123',
        createdAt: new Date('2026-12-17T10:00:00.000Z').toISOString(),
        confirmedAt: new Date('2026-12-17T10:05:00.000Z').toISOString(),
        checkoutUrl: null, // only pending payments expose a checkout URL
      },
    ]);
  });

  test('registrar → application existence checked via getById, no ownership check', async () => {
    mockGetById.mockResolvedValue(approvedApp);
    mockListByApplication.mockResolvedValue([]);

    const payments = await list(5, 9, 'registrar');

    expect(mockGetById).toHaveBeenCalledWith(5);
    expect(mockAssertOwnership).not.toHaveBeenCalled();
    expect(payments).toEqual([]);
  });

  test('student and other students\' applications → 404', async () => {
    mockAssertOwnership.mockRejectedValue(new AppError('Application not found', 404));
    await expect(list(5, 99, 'student')).rejects.toMatchObject({ statusCode: 404 });

    mockGetById.mockRejectedValue(new AppError('Application not found', 404));
    await expect(list(5, 9, 'registrar')).rejects.toMatchObject({ statusCode: 404 });
    expect(mockListByApplication).not.toHaveBeenCalled();
  });
});
