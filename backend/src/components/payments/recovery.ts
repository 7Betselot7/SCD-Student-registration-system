/**
 * Payment Adapter component — crash recovery + reconciliation + outbox dispatch.
 *
 * Three independent sweeps (all invoked at startup and on a timer by
 * src/index.ts, and also available for lazy per-application/per-payment
 * recovery from the service layer):
 *
 * 1. recoverPayments() — finishes application transitions that were
 *    interrupted AFTER the payment row reached its final status but BEFORE
 *    Application Management confirmed the transition (the payment-first
 *    consistency model of Task 7 — see report). Target statuses come from
 *    APP_TARGET_BY_PAYMENT: confirmed → registered, failed/cancelled →
 *    approved. A payment that cannot be synced (unexpected application
 *    status, missing application) is recorded in payment_recovery_issues
 *    instead of being silently discarded.
 *
 * 2. reconcilePendingPayments() — asks Chapa for the AUTHORITATIVE status
 *    of pending payments that carry attempt references but never received a
 *    (final) webhook: an initialization that ended ambiguously, or a
 *    webhook that was lost. NO-OP when Test Mode credentials are not
 *    configured. A reference the provider does not know (NOT_FOUND) is
 *    AMBIGUOUS — not proof of failure: the payment stays pending and a
 *    later sweep retries the SAME reference (only a verified terminal
 *    provider state may fail the attempt).
 *
 * 3. dispatchOutbox() — delivers queued `payment.confirmed` events
 *    at-least-once: a row is marked delivered ONLY when publishAck() shows
 *    at least one subscriber AND every subscriber acknowledged; otherwise it
 *    is retried with exponential backoff. Delivery is possible only while
 *    the payment is application-synced (never publish an event for a
 *    transition that has not been confirmed).
 *
 * Component boundaries: this module uses the Application Management ports
 * (getById, changeStatus), the component's own repository + ./chapa (the
 * ONLY outbound HTTP) + ./verification (shared fulfilment) + core/EventBus
 * (publishAck). It never imports ./service (service imports THIS module for
 * lazy recovery — one direction only, no cycle; ./verification likewise
 * never imports this module).
 */
import { eventBus } from '../../core/eventBus';
import { AppError } from '../../core/errors';
import * as applications from '../applications';
import {
  ChapaUnavailableError,
  isChapaConfigured,
  verifyPayment,
} from './chapa';
import * as repository from './repository';
import { applyVerification } from './verification';
import { APP_TARGET_BY_PAYMENT, OutboxRow, PaymentRow } from './types';

/** Upper bound of one sweep (kept small; the timer runs every 60s). */
const SWEEP_LIMIT = 20;

/** Exponential retry backoff for outbox delivery: 5s, 10s, … capped 300s. */
export function deliveryBackoffSeconds(attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 6);
  return Math.min(300, 5 * 2 ** exponent);
}

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * True only for a genuine "application not found" from the Applications
 * port. Database outages, connection failures and other temporary errors
 * are NOT 404s: they must be logged and retried by a later sweep instead of
 * being recorded as a permanent recovery issue.
 */
function isNotFound(err: unknown): boolean {
  return err instanceof AppError && err.statusCode === 404;
}

/**
 * Bring ONE final payment's application to its target status, fenced by the
 * shared operation lease. Safe to call repeatedly (idempotent): it claims
 * only unsynced payments with a free lease, and every write is conditional
 * on the claim token. Never throws — a failure is recorded as a recovery
 * issue (permanent conditions only) or logged for retry (temporary ones),
 * so sweeps keep making progress.
 */
export async function recoverOne(payment: PaymentRow): Promise<void> {
  // Defensive: only final payments are recoverable (candidates already
  // filter this; the guard also narrows the type for APP_TARGET_BY_PAYMENT).
  if (payment.status === 'pending' || payment.app_synced_at) return;

  let token: string | null = null;
  try {
    // Claim is inside the try: a database failure here must not abort the
    // sweep of the remaining candidates (logged + skipped instead).
    token = await repository.claimRecoveryOperation(payment.id);
    if (!token) return; // another worker owns it / already synced
    const activeToken = token; // narrowed: this worker's fencing token

    // Read the application through the owning component's port.
    let app: applications.ApplicationRow;
    try {
      app = await applications.getById(payment.application_id);
    } catch (err) {
      if (isNotFound(err)) {
        // Genuine 404 (should not happen: payments.application_id is ON
        // DELETE RESTRICT) — record it, never silently discard.
        await repository.markRecoveryIssue(
          payment,
          activeToken,
          'missing',
          `application not readable: ${errorDetail(err)}`,
        );
      } else {
        // Temporary error (database outage, connection failure, …): log it,
        // release the lease below, and let a later sweep retry. Never a
        // permanent issue row.
        console.error(
          `Payment recovery read failed for payment ${payment.id} (will retry):`,
          err,
        );
      }
      return;
    }

    const target = APP_TARGET_BY_PAYMENT[payment.status];

    if (app.status === target) {
      // Transition already happened (crash right after changeStatus) —
      // just confirm the sync so the outbox can proceed.
      await repository.markSynced(payment.id, activeToken);
      return;
    }

    if (app.status === 'payment_pending') {
      try {
        await applications.changeStatus(app.id, target, undefined, app.student_id);
        await repository.markSynced(payment.id, activeToken);
        return;
      } catch (err) {
        // Re-read: a concurrent request may have completed the transition
        // (or the application may have moved elsewhere) — decide on fresh
        // state, never on the stale error alone.
        let fresh: applications.ApplicationRow;
        try {
          fresh = await applications.getById(app.id);
        } catch (readErr) {
          if (isNotFound(readErr)) {
            // The application really is gone — permanent, record it.
            await repository.markRecoveryIssue(
              payment,
              activeToken,
              'missing',
              `changeStatus to "${target}" failed (${errorDetail(err)}) and application not found: ${errorDetail(readErr)}`,
            );
          } else {
            // Temporary re-read failure: log and retry on a later sweep.
            console.error(
              `Payment recovery re-read failed for payment ${payment.id} (will retry):`,
              readErr,
            );
          }
          return;
        }

        if (fresh.status === target) {
          await repository.markSynced(payment.id, activeToken);
          return;
        }

        if (fresh.status === 'payment_pending') {
          // Still waiting for the transition: the changeStatus failure is
          // likely temporary (or a concurrent worker is mid-flight). Log
          // and retry on a later sweep — NOT a permanent issue.
          console.error(
            `Payment recovery changeStatus failed for payment ${payment.id} (will retry): ${errorDetail(err)}`,
          );
          return;
        }

        // Unexpected status: not ours to change — record the issue for
        // inspection; the payment stays unsynchronized on purpose.
        await repository.markRecoveryIssue(
          payment,
          activeToken,
          fresh.status,
          `changeStatus to "${target}" failed: ${errorDetail(err)}; application now in unexpected status "${fresh.status}"`,
        );
        return;
      }
    }

    // Any other application status: not ours to change — record the issue
    // for inspection; the payment stays unsynchronized on purpose.
    await repository.markRecoveryIssue(
      payment,
      activeToken,
      app.status,
      `application in unexpected status "${app.status}"; payment ${payment.status} requires "${target}"`,
    );
  } catch (err) {
    // Never let one bad payment abort the sweep.
    console.error(`Payment recovery failed for payment ${payment.id}:`, err);
  } finally {
    // No-op after markSynced (token already cleared); releases the lease on
    // every other path so the payment can be retried later. Skipped when the
    // claim itself failed — then the lease was never ours to release.
    if (token) {
      try {
        await repository.releaseLease(payment.id, token);
      } catch (err) {
        console.error(`Payment lease release failed for payment ${payment.id}:`, err);
      }
    }
  }
}

/**
 * Sweep: recover every eligible payment (final, unsynced, free lease, no
 * recorded issue), oldest first. Returns how many candidates were attempted.
 */
export async function recoverPayments(limit = SWEEP_LIMIT): Promise<number> {
  const candidates = await repository.listRecoveryCandidates(limit);
  for (const payment of candidates) {
    await recoverOne(payment);
  }
  return candidates.length;
}

/**
 * Lazy recovery for the verify / initiate retry paths: attempt to finish
 * the interrupted transition of ONE payment (no issue-row filter — a stale
 * issue must not block healing on an explicit retry).
 */
export async function recoverOneById(paymentId: number): Promise<void> {
  const payment = await repository.findById(paymentId);
  if (!payment || payment.status === 'pending' || payment.app_synced_at) return;
  await recoverOne(payment);
}

/**
 * Lazy recovery for the initiate 409 path: attempt to finish every
 * unsynchronized final payment of ONE application, so an application stuck
 * in `payment_pending` can return to `approved`/`registered`.
 */
export async function recoverForApplication(applicationId: number): Promise<void> {
  const candidates = await repository.listRecoveryCandidates(SWEEP_LIMIT, applicationId);
  for (const payment of candidates) {
    await recoverOne(payment);
  }
}

/**
 * Deliver one claimed outbox row: `subscribed > 0 && acked === subscribed`
 * → delivered; anything else (no subscribers yet, a failed handler) → retry
 * with backoff. Never throws — a dispatch problem must not break the caller.
 */
async function deliverPaymentEvent(row: OutboxRow): Promise<boolean> {
  const claimed = await repository.claimOutboxDelivery(row.id);
  if (!claimed) return false; // raced / not synced yet / already delivered

  const token = claimed.delivery_token;
  if (!token) return false; // defensive: claim always returns a token

  try {
    if (claimed.event_name !== 'payment.confirmed') {
      await repository.markOutboxRetry(
        claimed.id,
        token,
        `unknown event "${claimed.event_name}"`,
        deliveryBackoffSeconds(claimed.attempts),
      );
      return false;
    }

    const { subscribed, acked } = await eventBus.publishAck(
      'payment.confirmed',
      claimed.payload as {
        applicationId: number;
        userId: number;
        paymentId: number;
        amount: number;
        txId: string;
        confirmedAt: string;
      },
    );

    if (subscribed > 0 && acked === subscribed) {
      await repository.markOutboxDelivered(claimed.id, token);
      return true;
    }

    const reason =
      subscribed === 0 ? 'no subscribers yet' : `acked ${acked}/${subscribed} subscribers`;
    await repository.markOutboxRetry(
      claimed.id,
      token,
      reason,
      deliveryBackoffSeconds(claimed.attempts),
    );
    return false;
  } catch (err) {
    // publishAck never rejects for handler failures; this guards repository
    // errors (e.g. markOutboxDelivered failed). Leave the delivery lease to
    // expire — the row is retried on the next sweep (at-least-once).
    console.error(`Outbox delivery failed for payment ${claimed.payment_id}:`, err);
    return false;
  }
}

/**
 * Sweep: deliver every due, unsynced-free, undelivered outbox row whose
 * payment is application-synced. Returns how many rows were delivered.
 */
export async function dispatchOutbox(limit = SWEEP_LIMIT): Promise<number> {
  const candidates = await repository.listOutboxCandidates(limit);
  let delivered = 0;
  for (const row of candidates) {
    if (await deliverPaymentEvent(row)) delivered += 1;
  }
  return delivered;
}

/**
 * Reconcile pending payments with Chapa: the authoritative verify answer
 * replaces a lost webhook or an ambiguous initialization. NO-OP (0) when
 * Test Mode is not configured — deployments and test suites without
 * credentials never touch the network here.
 *
 * Safety rules:
 *   - only rows past the age threshold with a FREE lease: an initialization
 *     request can no longer be in flight, and concurrent workers (student
 *     resume, webhook) are excluded by the claim inside applyVerification,
 *   - reference NOT_FOUND → AMBIGUOUS (propagation delay / transient
 *     provider inconsistency), never proof of terminal failure: the payment
 *     stays pending and the next sweep retries the same merchant reference
 *     and idempotency key; only verified terminal states (FAILED,
 *     CANCELLED, …) may reopen the application,
 *   - provider/network problems → logged, retried by a later sweep,
 *   - races (409 from applyVerification) → silently skipped.
 * Returns the number of candidates examined.
 */
export async function reconcilePendingPayments(limit = SWEEP_LIMIT): Promise<number> {
  if (!isChapaConfigured()) return 0; // no credentials → nothing to ask
  const candidates = await repository.listPendingReconciliationCandidates(limit);
  for (const payment of candidates) {
    try {
      if (!payment.merchant_reference) continue; // defensive: filter guarantees it
      const verification = await verifyPayment(payment.merchant_reference);
      // NOT_FOUND is passed through UNCHANGED: applyVerification treats it
      // like PENDING/AUTH_NEEDED (no writes, payment stays pending), so the
      // sweep retries on a later pass instead of failing the attempt.
      const result = await applyVerification(payment, verification);
      if (result.changed) {
        try {
          await dispatchOutbox();
        } catch (err) {
          console.error('Payment outbox dispatch failed (will retry on next sweep):', err);
        }
      }
    } catch (err) {
      if (err instanceof ChapaUnavailableError) {
        console.error(
          `Payment reconciliation for payment ${payment.id} unavailable (will retry):`,
          err.message,
        );
        continue;
      }
      if (err instanceof AppError && err.statusCode === 409) continue; // concurrent worker
      console.error(`Payment reconciliation failed for payment ${payment.id}:`, err);
    }
  }
  return candidates.length;
}

/**
 * One full sweep (recovery first, then reconciliation of pending attempts,
 * then delivery — a row can only be delivered after its payment has just
 * been synced). Startup + timer entry point; every failure is logged,
 * never fatal: the next sweep retries.
 */
export async function runPaymentSweep(): Promise<void> {
  try {
    await recoverPayments();
  } catch (err) {
    console.error('Payment recovery sweep failed:', err);
  }
  try {
    await reconcilePendingPayments();
  } catch (err) {
    console.error('Payment reconciliation sweep failed:', err);
  }
  try {
    await dispatchOutbox();
  } catch (err) {
    console.error('Payment outbox sweep failed:', err);
  }
}
