/**
 * Payment Adapter component — shared provider-verification application.
 *
 * ONE place where a Chapa verification result (from the student verify
 * endpoint, the webhook, or the reconciliation sweep) is turned into local
 * state — the payment-first consistency model from ./service.ts, unchanged:
 *
 *   1. cross-check the provider data against OUR payment row (amount,
 *      currency, merchant_reference) — a mismatch is NEVER fulfilled,
 *   2. claim the shared fencing-token operation lease,
 *   3. persist the provider transaction reference (while leased),
 *   4. conditional pending → final UPDATE + outbox INSERT in one transaction,
 *   5. application transition via Application Management's port
 *      (confirmed → registered; failed/cancelled → approved),
 *   6. confirm sync, then best-effort outbox dispatch.
 *
 * PENDING / AUTH_NEEDED / UNKNOWN leave the payment pending (no writes).
 * A final payment is idempotent: matching outcome → no-op, conflicting
 * outcome → 409 (never silently overwritten).
 *
 * Module boundaries: uses the component's repository, the Application
 * Management ports and ./chapa types only. It never imports ./recovery —
 * callers run lazy crash recovery (recoverOneById) BEFORE handing a final
 * payment here, and callers dispatch the outbox afterwards (the periodic
 * sweep does both), so recovery → verification stays a one-way dependency.
 */
import { config } from '../../core/config';
import { AppError } from '../../core/errors';
import * as applications from '../applications';
import * as repository from './repository';
import { ChapaVerification, ChapaVerifyStatus, toMinorUnits } from './chapa';
import {
  APP_TARGET_BY_PAYMENT,
  FinalStatus,
  PaymentRow,
  SafePayment,
  toSafePayment,
} from './types';

/** Result of applying one verification to one payment. */
export interface VerificationApplyResult {
  payment: SafePayment;
  application: applications.ApplicationRow;
  /** Provider status exactly as reported (diagnostics for the client). */
  providerStatus: string;
  /** True when THIS call changed the payment or the application. */
  changed: boolean;
}

/**
 * Provider status → local final status. PENDING / AUTH_NEEDED / NOT_FOUND /
 * UNKNOWN are deliberately NOT final: the payment stays pending so the
 * student can resume the hosted checkout (or the sweep can reconcile later).
 */
function finalStatusFor(status: ChapaVerifyStatus): FinalStatus | null {
  switch (status) {
    case 'SUCCESS':
      return 'confirmed';
    case 'FAILED':
    case 'INCOMPLETE': // attempt never completed → failed, application reopens
    case 'BLOCKED': // provider/fraud block → failed, application reopens
      return 'failed';
    case 'CANCELLED':
      return 'cancelled';
    default:
      return null; // PENDING, AUTH_NEEDED, NOT_FOUND, UNKNOWN
  }
}

function toIso(value: Date | string | null | undefined): string {
  if (value === null || value === undefined) return new Date().toISOString();
  return new Date(value).toISOString();
}

/**
 * Cross-check provider data against our row. Throws 409 on ANY mismatch —
 * an untrusted or inconsistent verification must never move local state.
 * SUCCESS additionally REQUIRES a matching amount + reference (a success
 * without them cannot be trusted either).
 */
function assertMatchesPayment(payment: PaymentRow, verification: ChapaVerification): void {
  const expectedMinor = toMinorUnits(Number(payment.amount));

  if (
    verification.merchantReference !== null &&
    payment.merchant_reference !== null &&
    verification.merchantReference !== payment.merchant_reference
  ) {
    throw new AppError('Payment verification mismatched the expected merchant reference', 409);
  }
  if (
    verification.currency !== null &&
    verification.currency.toUpperCase() !== payment.currency.toUpperCase()
  ) {
    throw new AppError('Payment verification mismatched the expected currency', 409);
  }

  // Chapa service fee: the hosted checkout charges Chapa's own fee ON TOP
  // of the initialized amount, and verify reports the GROSS customer
  // amount in amountMinor with the fee itemised in serviceFeeMinor —
  // established for merchant_reference scd1230-801 (512500 − 12500 =
  // 500000 = our initialized amount). A reported fee must be a nonnegative
  // integer that does not exceed the paid amount; anything else is an
  // inconsistent provider answer and is rejected (no tolerances).
  const serviceFee = verification.serviceFeeMinor ?? null;
  if (serviceFee !== null) {
    if (!Number.isInteger(serviceFee) || serviceFee < 0) {
      throw new AppError('Payment verification reported an invalid service fee', 409);
    }
    if (verification.amountMinor !== null && serviceFee > verification.amountMinor) {
      throw new AppError('Payment verification service fee exceeds the paid amount', 409);
    }
  }

  if (verification.amountMinor !== null && verification.amountMinor !== expectedMinor) {
    // Exact equality is the fee-excluded (or zero-fee) case above; the only
    // other accepted shape is an exact fee-inclusive match: gross − fee ===
    // expected. Every other amount/fee combination is rejected.
    const feeInclusiveMatch =
      serviceFee !== null && verification.amountMinor - serviceFee === expectedMinor;
    if (!feeInclusiveMatch) {
      throw new AppError('Payment verification mismatched the expected amount', 409);
    }
  }

  if (verification.status === 'SUCCESS') {
    if (verification.amountMinor === null) {
      throw new AppError('Payment verification is missing the amount', 409);
    }
    if (verification.merchantReference === null) {
      throw new AppError('Payment verification is missing the merchant reference', 409);
    }
  }
}

/**
 * Decide what to do after the application transition failed mid-request.
 * Returns true only when the application IS at the target status (treat the
 * request as a success — a concurrent worker/recovery finished the job).
 *
 * Guards, in order:
 *   - stale fencing token → another worker owns this payment now: never
 *     touch it (recovery will reconcile),
 *   - payment no longer in the status we wrote → never touch it,
 *   - application already at target → confirm the sync, report success,
 *   - payment already application-synced → its transition happened; do NOT
 *     revert (would desync), report failure so the client sees the error,
 *   - otherwise → compensate (revert + delete undelivered outbox, token-
 *     fenced) so the request is safely retryable.
 */
async function settleAfterFailedTransition(
  paymentId: number,
  token: string,
  from: FinalStatus,
): Promise<boolean> {
  try {
    const current = await repository.findById(paymentId);
    if (!current) return false;
    if (current.recovery_token !== token) return false; // lease lost
    if (current.status !== from) return false; // moved on under us

    const app = await applications.getById(current.application_id);
    const target = APP_TARGET_BY_PAYMENT[from];
    if (app.status === target) {
      await repository.markSynced(paymentId, token);
      return true; // reached target despite the port error → success
    }
    if (current.app_synced_at) return false; // synced but not at target: don't revert

    const reverted = await repository.compensate(paymentId, token, from);
    if (!reverted) {
      // A guard failed between our reads (race) — leave it to recovery.
      console.error(
        `Payment compensation skipped for payment ${paymentId} (state changed concurrently)`,
      );
    }
    return false;
  } catch (err) {
    // Compensation/settle failure must never mask the original error —
    // the recovery sweep covers whatever is left (logged).
    console.error(`Payment transition settle failed for payment ${paymentId}:`, err);
    return false;
  }
}

/**
 * Apply ONE provider verification to ONE payment (idempotent, fenced).
 *
 * Caller preconditions:
 *   - ownership (student endpoint) / signature (webhook) already checked,
 *   - for an already-FINAL payment the caller has run lazy recovery first,
 *   - `payment` is a fresh read (the claim below is still token-conditional).
 *
 * After a result with changed=true the caller should best-effort dispatch
 * the outbox (service/webhook do; the periodic sweep dispatches right after
 * reconciling). Never throws for "still pending at the provider": PENDING /
 * AUTH_NEEDED / UNKNOWN return changed=false with no writes. Throws 409 on
 * data mismatch, lost races and conflicting final states; other errors
 * propagate as-is.
 */
export async function applyVerification(
  payment: PaymentRow,
  verification: ChapaVerification,
): Promise<VerificationApplyResult> {
  // 1) Trust boundary: our row vs the provider's answer.
  assertMatchesPayment(payment, verification);

  const providerStatus = verification.rawStatus;
  const expectedFinal = finalStatusFor(verification.status);

  // Application read is needed on every path (payload userId + transitions).
  const application = await applications.getById(payment.application_id);

  // 2) Provider still says pending / not finished → no local change.
  if (!expectedFinal) {
    return {
      payment: toSafePayment(payment),
      application,
      providerStatus,
      changed: false,
    };
  }

  // 3) Already final: idempotent no-op on match, explicit 409 on conflict.
  if (payment.status !== 'pending') {
    if (payment.status === expectedFinal) {
      return {
        payment: toSafePayment(payment),
        application,
        providerStatus,
        changed: false,
      };
    }
    throw new AppError(
      `Payment already recorded as "${payment.status}" but provider verification reports ` +
        `"${verification.status}" — manual review required`,
      409,
    );
  }

  // 4) Claim the shared operation lease (fencing token), then finalise the
  //    payment row AND queue the outbox event atomically (own table).
  const token = await repository.claimPendingOperation(payment.id);
  if (!token) {
    const current = await repository.findById(payment.id);
    const message =
      current?.status === 'pending'
        ? 'Payment is already being processed by another request'
        : 'Payment was already processed by another request';
    throw new AppError(message, 409);
  }

  // Persist provider bookkeeping while we hold the lease: tx_id feeds the
  // payment.confirmed event payload; chapa_reference, the verified service
  // fee and the payment method are the receipt data (migration 007). The
  // local registration amount is NEVER written here.
  const txReference =
    verification.processorReference ??
    payment.chapa_reference ??
    payment.merchant_reference;
  const refsPatch: repository.ProviderRefsPatch = {};
  if (!payment.tx_id && txReference) {
    refsPatch.txId = txReference;
  }
  if (verification.processorReference && !payment.chapa_reference) {
    refsPatch.chapaReference = verification.processorReference;
  }
  const verifiedFee = verification.serviceFeeMinor ?? null;
  if (verifiedFee !== null && payment.service_fee_minor === null) {
    refsPatch.serviceFeeMinor = verifiedFee;
  }
  const verifiedMethod = verification.paymentMethod ?? null;
  if (verifiedMethod !== null && payment.payment_method === null) {
    refsPatch.paymentMethod = verifiedMethod;
  }
  if (Object.keys(refsPatch).length > 0) {
    const attached = await repository.attachProviderRefs(payment.id, token, refsPatch);
    if (!attached) {
      throw new AppError('Payment was already processed by another request', 409);
    }
  }

  // Preserve the provider's fee split for reconciliation: the local
  // registration amount (payments.amount) is never overwritten with the
  // gross total — only this audit line records gross vs fee vs local fee.
  // Runs once per payment (duplicate verifies return at step 3 above).
  const auditedFee = verification.serviceFeeMinor ?? null;
  if (auditedFee !== null) {
    console.info(
      `Payment ${payment.id}: verified gross ${verification.amountMinor} minor units ` +
        `(Chapa service fee ${auditedFee}, ` +
        `local fee ${toMinorUnits(Number(payment.amount))})`,
    );
  }

  const finalized = await repository.finalizeWithOutbox(
    payment.id,
    token,
    expectedFinal,
    (row) => ({
      // Payload built from the exact persisted row (confirmed_at included).
      applicationId: row.application_id,
      userId: application.student_id, // the STUDENT owner (never the caller id)
      paymentId: row.id,
      amount: Number(row.amount), // NUMERIC arrives as string
      txId: row.tx_id ?? '', // attached above for Chapa rows
      confirmedAt: toIso(row.confirmed_at),
    }),
  );
  if (!finalized) {
    throw new AppError('Payment was already processed by another request', 409);
  }

  // 5) Application transition via the owning component's port. The actor is
  //    always the STUDENT OWNER (same convention as the recovery sweep) —
  //    webhooks and sweeps have no authenticated caller of their own.
  const target = APP_TARGET_BY_PAYMENT[expectedFinal];
  let updatedApplication = application;
  if (application.status !== target) {
    try {
      updatedApplication = await applications.changeStatus(
        application.id,
        target,
        undefined,
        application.student_id,
      );
    } catch (err) {
      const reachedTarget = await settleAfterFailedTransition(
        payment.id,
        token,
        expectedFinal,
      );
      if (!reachedTarget) throw err; // compensated (or recovery owns it)

      // Target reached despite the port error (concurrent worker won) —
      // report success with fresh state.
      const freshPayment = await repository.findById(payment.id);
      const freshApp = await applications.getById(application.id);
      if (!freshPayment) throw err; // unreachable in practice; keep the original error
      return {
        payment: toSafePayment(freshPayment),
        application: freshApp,
        providerStatus,
        changed: true,
      };
    }
  }
  // Skipping the port when the application is already in the target status
  // happens for failure/cancel on an `approved` application (stale state) —
  // no write to another component's tables is performed.

  // 6) Confirm the sync (fenced). A sync-flag failure is logged, not
  //    thrown: both business writes succeeded and the recovery sweep
  //    completes the flag; the caller (or the sweep) dispatches the event.
  try {
    await repository.markSynced(payment.id, token);
  } catch (err) {
    console.error(
      `Payment ${payment.id}: marking application-sync failed (recovery will retry):`,
      err,
    );
  }

  return {
    payment: toSafePayment(finalized),
    application: updatedApplication,
    providerStatus,
    changed: true,
  };
}

/**
 * Server-configured fee for the payment history endpoint (clients never
 * supply amount/currency; this only surfaces what the backend will charge).
 */
export function configuredFee(): { amount: number; currency: string } {
  return { amount: config.paymentFeeAmount, currency: config.paymentFeeCurrency };
}
