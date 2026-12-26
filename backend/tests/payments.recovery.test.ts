/**
 * Payment Adapter — recovery + reconciliation + outbox dispatcher tests.
 *
 * Mocks the repository, the Application Management ports, the Chapa client
 * and ./verification (fulfilment); uses the REAL EventBus (publishAck) so
 * delivery decisions are exercised end to end at the unit level. Covers:
 * fencing-token claims, the three recoverable outcomes (confirmed/failed/
 * cancelled), unexpected application states → recovery issues, provider
 * reconciliation of pending attempts (configured / ambiguous NOT_FOUND /
 * unreachable),
 * delivery rules (synced-only, zero-subscriber retry, ack-based delivery)
 * and backoff.
 */
import { eventBus } from '../src/core/eventBus';
import { AppError } from '../src/core/errors';
import * as applications from '../src/components/applications';
import * as repository from '../src/components/payments/repository';
import * as chapa from '../src/components/payments/chapa';
import * as verification from '../src/components/payments/verification';
import {
  deliveryBackoffSeconds,
  dispatchOutbox,
  recoverForApplication,
  recoverOne,
  recoverOneById,
  recoverPayments,
  reconcilePendingPayments,
  runPaymentSweep,
} from '../src/components/payments/recovery';
import type { OutboxRow, PaymentRow } from '../src/components/payments/types';

jest.mock('../src/components/applications', () => ({
  getById: jest.fn(),
  changeStatus: jest.fn(),
}));

jest.mock('../src/components/payments/repository', () => ({
  findById: jest.fn(),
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

// Real classes + mocked network boundary.
jest.mock('../src/components/payments/chapa', () => {
  const actual = jest.requireActual('../src/components/payments/chapa');
  return {
    ...actual,
    verifyPayment: jest.fn(),
    isChapaConfigured: jest.fn(() => true),
  };
});

// Reconciliation delegates fulfilment to the shared module (covered by the
// unit suite) — mocked here so these tests target the SWEEP rules only.
jest.mock('../src/components/payments/verification', () => ({
  applyVerification: jest.fn(),
  configuredFee: jest.fn(),
}));

const mockGetById = applications.getById as jest.MockedFunction<typeof applications.getById>;
const mockChangeStatus = applications.changeStatus as jest.MockedFunction<
  typeof applications.changeStatus
>;
const mockFindById = repository.findById as jest.MockedFunction<typeof repository.findById>;
const mockClaimRecovery = repository.claimRecoveryOperation as jest.MockedFunction<
  typeof repository.claimRecoveryOperation
>;
const mockMarkSynced = repository.markSynced as jest.MockedFunction<typeof repository.markSynced>;
const mockReleaseLease = repository.releaseLease as jest.MockedFunction<
  typeof repository.releaseLease
>;
const mockMarkRecoveryIssue = repository.markRecoveryIssue as jest.MockedFunction<
  typeof repository.markRecoveryIssue
>;
const mockListRecoveryCandidates = repository.listRecoveryCandidates as jest.MockedFunction<
  typeof repository.listRecoveryCandidates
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
const mockListPendingReconciliation =
  repository.listPendingReconciliationCandidates as jest.MockedFunction<
    typeof repository.listPendingReconciliationCandidates
  >;
const mockVerifyPayment = chapa.verifyPayment as jest.MockedFunction<typeof chapa.verifyPayment>;
const mockIsChapaConfigured = chapa.isChapaConfigured as jest.MockedFunction<
  typeof chapa.isChapaConfigured
>;
const mockApplyVerification = verification.applyVerification as jest.MockedFunction<
  typeof verification.applyVerification
>;

const TOKEN = 'fencing-token-1';

const payment = (overrides: Partial<PaymentRow> = {}): PaymentRow =>
  ({
    id: 77,
    application_id: 5,
    amount: '5000.00',
    currency: 'ETB',
    status: 'confirmed',
    tx_id: 'CHAPA-PROC-abc',
    created_at: new Date('2026-12-17T10:00:00.000Z'),
    confirmed_at: new Date('2026-12-17T10:05:00.000Z'),
    app_synced_at: null,
    recovery_token: null,
    recovery_lease_until: null,
    merchant_reference: 'scd5-77',
    idempotency_key: 'idem-77',
    checkout_url: 'https://checkout.chapa.test/abc',
    chapa_reference: null,
    ...overrides,
  }) as PaymentRow;

const app = (status: string) =>
  ({ id: 5, student_id: 42, status }) as applications.ApplicationRow;

const outboxRow = (overrides: Partial<OutboxRow> = {}): OutboxRow =>
  ({
    id: 1,
    payment_id: 77,
    event_name: 'payment.confirmed',
    payload: {
      applicationId: 5,
      userId: 42,
      paymentId: 77,
      amount: 5000,
      txId: 'CHAPA-PROC-abc',
      confirmedAt: '2026-12-17T10:05:00.000Z',
    },
    delivered_at: null,
    attempts: 1,
    last_error: null,
    next_attempt_at: new Date(0),
    delivery_lease_until: null,
    delivery_token: null,
    created_at: new Date('2026-12-17T10:05:00.000Z'),
    ...overrides,
  }) as OutboxRow;

type ConfirmedPayload = { paymentId: number };
let events: ConfirmedPayload[] = [];
let unsubscribe: () => void = () => undefined;

beforeEach(() => {
  jest.clearAllMocks();
  events = [];
  unsubscribe = eventBus.subscribe('payment.confirmed', (payload) => {
    events.push(payload);
  });

  // Safe defaults: claims succeed, sync/release succeed, nothing pending.
  mockClaimRecovery.mockResolvedValue(TOKEN);
  mockMarkSynced.mockResolvedValue(true);
  mockReleaseLease.mockResolvedValue(true);
  mockMarkRecoveryIssue.mockResolvedValue(true);
  mockListRecoveryCandidates.mockResolvedValue([]);
  mockListOutboxCandidates.mockResolvedValue([]);
  mockListPendingReconciliation.mockResolvedValue([]);
  mockIsChapaConfigured.mockReturnValue(true);
  mockApplyVerification.mockResolvedValue({
    payment: { id: 77 } as never,
    application: { id: 5 } as never,
    providerStatus: 'SUCCESS',
    changed: true,
  });
});

afterEach(() => unsubscribe());

// ---------------------------------------------------------------------------
// recoverOne / recoverPayments — application transition completion
// ---------------------------------------------------------------------------
describe('recoverOne', () => {
  test('confirmed payment + payment_pending application → transition to registered, then sync', async () => {
    mockGetById.mockResolvedValue(app('payment_pending'));
    mockChangeStatus.mockResolvedValue(app('registered'));

    await recoverOne(payment({ status: 'confirmed' }));

    expect(mockClaimRecovery).toHaveBeenCalledWith(77);
    expect(mockChangeStatus).toHaveBeenCalledWith(5, 'registered', undefined, 42);
    expect(mockMarkSynced).toHaveBeenCalledWith(77, TOKEN);
    expect(mockMarkRecoveryIssue).not.toHaveBeenCalled();
    expect(mockReleaseLease).toHaveBeenCalledWith(77, TOKEN); // finally (no-op after sync)
  });

  test('failed payment + payment_pending application → transition back to approved', async () => {
    mockGetById.mockResolvedValue(app('payment_pending'));
    mockChangeStatus.mockResolvedValue(app('approved'));

    await recoverOne(payment({ status: 'failed' }));

    expect(mockChangeStatus).toHaveBeenCalledWith(5, 'approved', undefined, 42);
    expect(mockMarkSynced).toHaveBeenCalledWith(77, TOKEN);
    expect(mockMarkRecoveryIssue).not.toHaveBeenCalled();
  });

  test('cancelled payment + payment_pending application → transition back to approved', async () => {
    mockGetById.mockResolvedValue(app('payment_pending'));
    mockChangeStatus.mockResolvedValue(app('approved'));

    await recoverOne(payment({ status: 'cancelled' }));

    expect(mockChangeStatus).toHaveBeenCalledWith(5, 'approved', undefined, 42);
    expect(mockMarkSynced).toHaveBeenCalledWith(77, TOKEN);
  });

  test('application already at target → sync only, no transition write', async () => {
    mockGetById.mockResolvedValue(app('registered'));

    await recoverOne(payment({ status: 'confirmed' }));

    expect(mockChangeStatus).not.toHaveBeenCalled();
    expect(mockMarkSynced).toHaveBeenCalledWith(77, TOKEN);
    expect(mockMarkRecoveryIssue).not.toHaveBeenCalled();
  });

  test('unexpected application status → recovery issue recorded, no transition, no sync', async () => {
    mockGetById.mockResolvedValue(app('draft'));

    await recoverOne(payment({ status: 'confirmed' }));

    expect(mockChangeStatus).not.toHaveBeenCalled();
    expect(mockMarkSynced).not.toHaveBeenCalled();
    expect(mockMarkRecoveryIssue).toHaveBeenCalledWith(
      expect.objectContaining({ id: 77 }),
      TOKEN,
      'draft',
      expect.stringContaining('unexpected status'),
    );
    expect(mockReleaseLease).toHaveBeenCalledWith(77, TOKEN); // lease released
  });

  test('claim lost (another worker) → nothing happens', async () => {
    mockClaimRecovery.mockResolvedValue(null);

    await recoverOne(payment());

    expect(mockGetById).not.toHaveBeenCalled();
    expect(mockChangeStatus).not.toHaveBeenCalled();
    expect(mockMarkSynced).not.toHaveBeenCalled();
    expect(mockReleaseLease).not.toHaveBeenCalled(); // not ours to release
  });

  test('pending payment guard → never claimed (defensive)', async () => {
    await recoverOne(payment({ status: 'pending' }));

    expect(mockClaimRecovery).not.toHaveBeenCalled();
    expect(mockChangeStatus).not.toHaveBeenCalled();
  });

  test('already-synced payment guard → never claimed (defensive)', async () => {
    await recoverOne(payment({ app_synced_at: new Date() }));

    expect(mockClaimRecovery).not.toHaveBeenCalled();
  });

  test('missing application (genuine 404) → recovery issue with detail, never silently discarded', async () => {
    mockGetById.mockRejectedValue(new AppError('Application not found', 404));

    await recoverOne(payment());

    expect(mockChangeStatus).not.toHaveBeenCalled();
    expect(mockMarkRecoveryIssue).toHaveBeenCalledWith(
      expect.objectContaining({ id: 77 }),
      TOKEN,
      'missing',
      expect.stringContaining('application not readable'),
    );
  });

  test('transient getById failure (db outage, not a 404) → logged, NO permanent issue, lease released', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockGetById.mockRejectedValue(new Error('connection terminated unexpectedly'));

    await recoverOne(payment());

    expect(mockChangeStatus).not.toHaveBeenCalled();
    expect(mockMarkRecoveryIssue).not.toHaveBeenCalled(); // temporary → retry, not an issue
    expect(mockMarkSynced).not.toHaveBeenCalled();
    expect(mockReleaseLease).toHaveBeenCalledWith(77, TOKEN); // later sweep can retry
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('will retry'),
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });

  test('changeStatus fails but re-read shows target reached → sync, no issue', async () => {
    mockGetById
      .mockResolvedValueOnce(app('payment_pending'))
      .mockResolvedValueOnce(app('registered'));
    mockChangeStatus.mockRejectedValue(new AppErrorLike('Invalid status transition'));

    await recoverOne(payment({ status: 'confirmed' }));

    expect(mockMarkSynced).toHaveBeenCalledWith(77, TOKEN);
    expect(mockMarkRecoveryIssue).not.toHaveBeenCalled();
  });

  test('transient changeStatus failure, re-read still payment_pending → retryable, NO issue', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockGetById
      .mockResolvedValueOnce(app('payment_pending'))
      .mockResolvedValueOnce(app('payment_pending'));
    mockChangeStatus.mockRejectedValue(new Error('connection reset by peer'));

    await recoverOne(payment({ status: 'confirmed' }));

    expect(mockMarkSynced).not.toHaveBeenCalled();
    expect(mockMarkRecoveryIssue).not.toHaveBeenCalled(); // still pending → retried, not permanent
    expect(mockReleaseLease).toHaveBeenCalledWith(77, TOKEN); // later sweep can retry
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('will retry'),
    );
    errorSpy.mockRestore();
  });

  test('changeStatus fails and re-read shows an unexpected status → issue recorded, no sync', async () => {
    mockGetById
      .mockResolvedValueOnce(app('payment_pending'))
      .mockResolvedValueOnce(app('rejected'));
    mockChangeStatus.mockRejectedValue(new AppErrorLike('Invalid status transition'));

    await recoverOne(payment({ status: 'confirmed' }));

    expect(mockMarkSynced).not.toHaveBeenCalled();
    expect(mockMarkRecoveryIssue).toHaveBeenCalledWith(
      expect.objectContaining({ id: 77 }),
      TOKEN,
      'rejected',
      expect.stringContaining('changeStatus to "registered" failed'),
    );
  });

  test('changeStatus fails and re-read returns genuine 404 → missing-application issue', async () => {
    mockGetById
      .mockResolvedValueOnce(app('payment_pending'))
      .mockRejectedValueOnce(new AppError('Application not found', 404));
    mockChangeStatus.mockRejectedValue(new AppErrorLike('Invalid status transition'));

    await recoverOne(payment({ status: 'confirmed' }));

    expect(mockMarkRecoveryIssue).toHaveBeenCalledWith(
      expect.objectContaining({ id: 77 }),
      TOKEN,
      'missing',
      expect.stringContaining('application not found'),
    );
  });

  test('changeStatus fails and re-read fails transiently → logged, NO issue, retryable', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockGetById
      .mockResolvedValueOnce(app('payment_pending'))
      .mockRejectedValueOnce(new Error('database is not accepting connections'));
    mockChangeStatus.mockRejectedValue(new AppErrorLike('Invalid status transition'));

    await recoverOne(payment({ status: 'confirmed' }));

    expect(mockMarkRecoveryIssue).not.toHaveBeenCalled();
    expect(mockMarkSynced).not.toHaveBeenCalled();
    expect(mockReleaseLease).toHaveBeenCalledWith(77, TOKEN);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('will retry'),
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });

  test('a thrown claim never aborts the caller (logged, no rethrow)', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockClaimRecovery.mockRejectedValue(new Error('db down'));

    await expect(recoverOne(payment())).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

/** Minimal stand-in for AppError (only .message is used by recovery). */
class AppErrorLike extends Error {}

describe('recoverPayments / recoverForApplication / recoverOneById', () => {
  test('recoverPayments sweeps every candidate oldest-first', async () => {
    const candidates = [
      payment({ id: 1, status: 'confirmed' }), // target: registered
      payment({ id: 2, status: 'failed' }), // target: approved
      payment({ id: 3, status: 'cancelled' }), // target: approved
    ];
    mockListRecoveryCandidates.mockResolvedValue(candidates);
    // Each application already sits at ITS payment's target status.
    mockGetById
      .mockResolvedValueOnce(app('registered'))
      .mockResolvedValueOnce(app('approved'))
      .mockResolvedValueOnce(app('approved'));
    mockClaimRecovery.mockResolvedValue(TOKEN);

    const processed = await recoverPayments();

    expect(processed).toBe(3);
    expect(mockListRecoveryCandidates).toHaveBeenCalledWith(20);
    expect(mockClaimRecovery).toHaveBeenCalledTimes(3);
    expect(mockMarkSynced).toHaveBeenCalledTimes(3); // all three confirmed as synced
    expect(mockMarkRecoveryIssue).not.toHaveBeenCalled();
  });

  test('recoverForApplication filters candidates by application id', async () => {
    mockListRecoveryCandidates.mockResolvedValue([payment()]);

    await recoverForApplication(5);

    expect(mockListRecoveryCandidates).toHaveBeenCalledWith(20, 5);
  });

  test('recoverOneById skips pending and already-synced payments', async () => {
    mockFindById.mockResolvedValueOnce(payment({ status: 'pending' }));
    mockFindById.mockResolvedValueOnce(payment({ app_synced_at: new Date() }));
    mockFindById.mockResolvedValueOnce(null);

    await recoverOneById(77);
    await recoverOneById(77);
    await recoverOneById(77);

    expect(mockClaimRecovery).not.toHaveBeenCalled();
  });

  test('recoverOneById runs recovery for an unsynced final payment', async () => {
    mockFindById.mockResolvedValue(payment({ status: 'failed' }));
    mockGetById.mockResolvedValue(app('approved')); // already at target

    await recoverOneById(77);

    expect(mockClaimRecovery).toHaveBeenCalledWith(77);
    expect(mockMarkSynced).toHaveBeenCalledWith(77, TOKEN);
  });
});

// ---------------------------------------------------------------------------
// dispatchOutbox — at-least-once delivery rules
// ---------------------------------------------------------------------------
describe('dispatchOutbox', () => {
  test('no due rows → 0, nothing claimed', async () => {
    expect(await dispatchOutbox()).toBe(0);
    expect(mockClaimOutboxDelivery).not.toHaveBeenCalled();
  });

  test('subscriber acks → row delivered, handler invoked once in this dispatch', async () => {
    mockListOutboxCandidates.mockResolvedValue([outboxRow()]);
    mockClaimOutboxDelivery.mockResolvedValue(
      outboxRow({ delivery_token: 'delivery-token', attempts: 1 }),
    );
    mockMarkOutboxDelivered.mockResolvedValue(true);

    const delivered = await dispatchOutbox();

    expect(delivered).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ paymentId: 77 });
    expect(mockMarkOutboxDelivered).toHaveBeenCalledWith(1, 'delivery-token');
    expect(mockMarkOutboxRetry).not.toHaveBeenCalled();
  });

  test('zero subscribers → NOT delivered, retried with the documented reason', async () => {
    unsubscribe(); // no subscriber at all
    mockListOutboxCandidates.mockResolvedValue([outboxRow()]);
    mockClaimOutboxDelivery.mockResolvedValue(
      outboxRow({ delivery_token: 'delivery-token', attempts: 1 }),
    );
    mockMarkOutboxRetry.mockResolvedValue(true);

    const delivered = await dispatchOutbox();

    expect(delivered).toBe(0);
    expect(events).toHaveLength(0);
    expect(mockMarkOutboxDelivered).not.toHaveBeenCalled();
    expect(mockMarkOutboxRetry).toHaveBeenCalledWith(
      1,
      'delivery-token',
      'no subscribers yet',
      5, // first retry after 5s
    );
  });

  test('partial ack (one of two handlers failed) → retried, not delivered', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const unsubFailing = eventBus.subscribe('payment.confirmed', async () => {
      throw new Error('handler failed');
    }); // second subscriber (the beforeEach one succeeds)
    try {
      mockListOutboxCandidates.mockResolvedValue([outboxRow()]);
      mockClaimOutboxDelivery.mockResolvedValue(
        outboxRow({ delivery_token: 'delivery-token', attempts: 1 }),
      );
      mockMarkOutboxRetry.mockResolvedValue(true);

      const delivered = await dispatchOutbox();

      expect(delivered).toBe(0);
      expect(mockMarkOutboxDelivered).not.toHaveBeenCalled();
      expect(mockMarkOutboxRetry).toHaveBeenCalledWith(
        1,
        'delivery-token',
        'acked 1/2 subscribers',
        5,
      );
    } finally {
      unsubFailing(); // never leak the failing handler into later tests
      errorSpy.mockRestore();
    }
  });

  test('claim lost (lease held / already delivered) → row skipped', async () => {
    mockListOutboxCandidates.mockResolvedValue([outboxRow()]);
    mockClaimOutboxDelivery.mockResolvedValue(null);

    expect(await dispatchOutbox()).toBe(0);
    expect(mockMarkOutboxDelivered).not.toHaveBeenCalled();
    expect(mockMarkOutboxRetry).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  test('delivery failure is logged and never rejects', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockListOutboxCandidates.mockResolvedValue([outboxRow()]);
    mockClaimOutboxDelivery.mockResolvedValue(
      outboxRow({ delivery_token: 'delivery-token' }),
    );
    mockMarkOutboxDelivered.mockRejectedValue(new Error('db down'));

    await expect(dispatchOutbox()).resolves.toBe(0);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  test('unknown event name → retried with an explanatory reason', async () => {
    mockListOutboxCandidates.mockResolvedValue([outboxRow({ event_name: 'bogus.event' })]);
    mockClaimOutboxDelivery.mockResolvedValue(
      outboxRow({ event_name: 'bogus.event', delivery_token: 'delivery-token' }),
    );
    mockMarkOutboxRetry.mockResolvedValue(true);

    expect(await dispatchOutbox()).toBe(0);
    expect(mockMarkOutboxRetry).toHaveBeenCalledWith(
      1,
      'delivery-token',
      'unknown event "bogus.event"',
      5,
    );
    expect(events).toHaveLength(0);
  });
});

describe('deliveryBackoffSeconds', () => {
  test('doubles from 5s and caps at 300s', () => {
    expect(deliveryBackoffSeconds(1)).toBe(5);
    expect(deliveryBackoffSeconds(2)).toBe(10);
    expect(deliveryBackoffSeconds(3)).toBe(20);
    expect(deliveryBackoffSeconds(4)).toBe(40);
    expect(deliveryBackoffSeconds(8)).toBe(300); // 5·2^7 = 640 → capped
    expect(deliveryBackoffSeconds(99)).toBe(300);
  });
});

// ---------------------------------------------------------------------------
// reconcilePendingPayments — provider reconciliation of pending attempts
// ---------------------------------------------------------------------------
describe('reconcilePendingPayments', () => {
  const pendingAttempt = payment({
    status: 'pending',
    tx_id: null,
    confirmed_at: null,
    merchant_reference: 'scd5-77',
  });

  test('Test Mode NOT configured → 0, no repository or provider call', async () => {
    mockIsChapaConfigured.mockReturnValue(false);

    expect(await reconcilePendingPayments()).toBe(0);
    expect(mockListPendingReconciliation).not.toHaveBeenCalled();
    expect(mockVerifyPayment).not.toHaveBeenCalled();
  });

  test('no candidates → 0, provider never called', async () => {
    expect(await reconcilePendingPayments()).toBe(0);
    expect(mockListPendingReconciliation).toHaveBeenCalledWith(20);
    expect(mockVerifyPayment).not.toHaveBeenCalled();
  });

  test('candidate with SUCCESS → verify by merchant_reference, fulfilment applied, event dispatched', async () => {
    mockListPendingReconciliation.mockResolvedValue([pendingAttempt]);
    mockVerifyPayment.mockResolvedValue({
      status: 'SUCCESS',
      rawStatus: 'SUCCESS',
      amountMinor: 500000,
      currency: 'ETB',
      merchantReference: 'scd5-77',
      processorReference: 'CHAPA-PROC-123',
      checkoutUrl: null,
    });

    const processed = await reconcilePendingPayments();

    expect(processed).toBe(1);
    expect(mockVerifyPayment).toHaveBeenCalledWith('scd5-77');
    expect(mockApplyVerification).toHaveBeenCalledWith(
      expect.objectContaining({ id: 77, status: 'pending' }),
      expect.objectContaining({ status: 'SUCCESS' }),
    );
    expect(mockListOutboxCandidates).toHaveBeenCalled(); // dispatch attempted
  });

  test('reference NOT_FOUND → ambiguous: passed through UNCHANGED, payment stays pending', async () => {
    // NOT_FOUND is never proof of terminal failure (propagation delay /
    // transient provider inconsistency): the sweep must NOT coerce it to
    // FAILED, must NOT reopen the application, and must retry the SAME
    // merchant reference on a later pass.
    mockListPendingReconciliation.mockResolvedValue([pendingAttempt]);
    mockVerifyPayment.mockResolvedValue({
      status: 'NOT_FOUND',
      rawStatus: 'NOT_FOUND',
      amountMinor: null,
      currency: null,
      merchantReference: 'scd5-77',
      processorReference: null,
      checkoutUrl: null,
    });
    mockApplyVerification.mockResolvedValue({
      payment: { id: 77, status: 'pending' } as never,
      application: { id: 1, status: 'payment_pending' } as never,
      providerStatus: 'NOT_FOUND',
      changed: false,
    });

    await reconcilePendingPayments();

    expect(mockVerifyPayment).toHaveBeenCalledWith('scd5-77');
    // Passed through as NOT_FOUND — no FAILED coercion, no local change:
    expect(mockApplyVerification).toHaveBeenCalledWith(
      expect.objectContaining({ id: 77, status: 'pending' }),
      expect.objectContaining({ status: 'NOT_FOUND', rawStatus: 'NOT_FOUND' }),
    );
    // changed=false → no outbox dispatch attempt for this candidate:
    expect(mockListOutboxCandidates).not.toHaveBeenCalled();
  });

  test('provider unreachable → logged, no fulfilment, never throws', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockListPendingReconciliation.mockResolvedValue([pendingAttempt]);
    mockVerifyPayment.mockRejectedValue(new chapa.ChapaUnavailableError('connect timeout'));

    await expect(reconcilePendingPayments()).resolves.toBe(1);

    expect(mockApplyVerification).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('unavailable (will retry)'),
      expect.any(String),
    );
    errorSpy.mockRestore();
  });

  test('race (409 from fulfilment) → skipped silently, next candidate still processed', async () => {
    const second = payment({ id: 78, merchant_reference: 'scd5-78' });
    mockListPendingReconciliation.mockResolvedValue([pendingAttempt, second]);
    mockVerifyPayment
      .mockResolvedValueOnce({
        status: 'SUCCESS',
        rawStatus: 'SUCCESS',
        amountMinor: 500000,
        currency: 'ETB',
        merchantReference: 'scd5-77',
        processorReference: null,
        checkoutUrl: null,
      })
      .mockResolvedValueOnce({
        status: 'SUCCESS',
        rawStatus: 'SUCCESS',
        amountMinor: 500000,
        currency: 'ETB',
        merchantReference: 'scd5-78',
        processorReference: null,
        checkoutUrl: null,
      });
    mockApplyVerification
      .mockRejectedValueOnce(new AppError('Payment is already being processed', 409))
      .mockResolvedValueOnce({
        payment: { id: 78 } as never,
        application: { id: 5 } as never,
        providerStatus: 'SUCCESS',
        changed: true,
      });

    await expect(reconcilePendingPayments()).resolves.toBe(2);
    expect(mockApplyVerification).toHaveBeenCalledTimes(2);
  });

  test('unexpected fulfilment error → logged, sweep continues', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockListPendingReconciliation.mockResolvedValue([pendingAttempt]);
    mockVerifyPayment.mockResolvedValue({
      status: 'SUCCESS',
      rawStatus: 'SUCCESS',
      amountMinor: 500000,
      currency: 'ETB',
      merchantReference: 'scd5-77',
      processorReference: null,
      checkoutUrl: null,
    });
    mockApplyVerification.mockRejectedValue(new Error('db down'));

    await expect(reconcilePendingPayments()).resolves.toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('reconciliation failed'),
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });
});

describe('runPaymentSweep', () => {
  test('recovery failure is logged but the outbox dispatch still runs', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockListRecoveryCandidates.mockRejectedValue(new Error('recovery db down'));
    mockListOutboxCandidates.mockResolvedValue([]);

    await expect(runPaymentSweep()).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith(
      'Payment recovery sweep failed:',
      expect.any(Error),
    );
    expect(mockListOutboxCandidates).toHaveBeenCalled(); // dispatch still attempted
    errorSpy.mockRestore();
  });

  test('reconciliation failure is logged, dispatch still runs', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockListPendingReconciliation.mockRejectedValue(new Error('reconcile db down'));
    mockListOutboxCandidates.mockResolvedValue([]);

    await expect(runPaymentSweep()).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith(
      'Payment reconciliation sweep failed:',
      expect.any(Error),
    );
    expect(mockListOutboxCandidates).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  test('dispatch failure is logged and swallowed', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockListOutboxCandidates.mockRejectedValue(new Error('outbox db down'));

    await expect(runPaymentSweep()).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith(
      'Payment outbox sweep failed:',
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });
});
