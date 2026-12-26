/**
 * Payment Adapter component — service (Chapa Test Mode hosted checkout).
 *
 * Responsibilities:
 *   - initiate a fee payment for an `approved` application (student owner):
 *     create/reuse ONE pending attempt, persist idempotent Chapa references,
 *     open the hosted checkout and hand the browser its URL,
 *   - verify a payment against the Chapa API on behalf of the owner student
 *     (`POST /api/payments/:paymentId/verify`) — the browser return alone
 *     is NEVER trusted,
 *   - apply provider verifications (shared with the webhook and the
 *     reconciliation sweep via ./verification.ts),
 *   - list payment history for an application,
 *   - queue `payment.confirmed` in the transactional outbox, delivered
 *     at-least-once only after the payment AND the application transition
 *     have both been confirmed (see ./recovery.ts).
 *
 * Component boundaries:
 *   - requires Authentication (`Role` type; HTTP middleware lives in routes)
 *   - requires Application Management (`assertOwnership`, `getById`,
 *     `changeStatus` ports) — ALL application status/history writes go
 *     through `changeStatus`; this component never touches the
 *     `applications` or `application_status_history` tables
 *   - requires Chapa Test Mode (./chapa.ts is the ONLY outbound HTTP):
 *     credentials are optional at startup (lazy, useful 503 when missing),
 *     live keys are rejected, no real money is ever processed
 *   - owns ALL reads/writes of the `payments`, `payment_outbox` and
 *     `payment_recovery_issues` tables via its repository
 *   - publishes `payment.confirmed` on core/EventBus through the outbox
 *     dispatcher (existing EventMap contract, unchanged)
 *
 * Consistency model (no cross-component transaction exists — see report):
 * the payment row is finalised FIRST (own table, own conditional UPDATE +
 * outbox INSERT in one transaction), then the application transition runs
 * through Application Management's port, then the sync flag is set. If the
 * application transition fails, the payment row is compensated back
 * (token-fenced revert + undelivered outbox delete), leaving the system
 * retryable; if the process crashes in between, the recovery sweep finishes
 * the transition later (fencing-token lease prevents double-writes).
 * Atomicity across the two components is NOT claimed.
 *
 * Ambiguous initialization (timeout / network / 5xx after the attempt refs
 * were persisted): the payment STAYS pending without a checkout URL and the
 * application stays `payment_pending` — the client retries, initiate() finds
 * the same row and re-opens the checkout with the SAME Idempotency-Key, so
 * Chapa deduplicates instead of creating a second checkout.
 */
import { randomUUID } from 'crypto';
import { config } from '../../core/config';
import { AppError } from '../../core/errors';
import * as applications from '../applications';
import { getUserName, type Role } from '../auth';
import {
  ChapaRejectionError,
  ChapaUnavailableError,
  ChapaVerification,
  assertChapaConfigured,
  initializeHosted,
  toMinorUnits,
  verifyPayment,
} from './chapa';
import * as repository from './repository';
import { dispatchOutbox, recoverForApplication, recoverOneById } from './recovery';
import {
  PaymentReceipt,
  PaymentRow,
  SafePayment,
  toSafePayment,
} from './types';
import { VerificationApplyResult, applyVerification } from './verification';

/**
 * Minutes after which a pending payment sitting on an `approved` application
 * counts as stale (only possible when an initiation compensation could not
 * run). Self-healed on the next initiation attempt — see repository.
 */
export const STALE_PENDING_MINUTES = 5;

/** PostgreSQL unique-violation SQLSTATE raised by uq_payments_one_pending. */
function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === '23505'
  );
}

/**
 * Our idempotent merchant reference for one attempt: `scd<app>-<payment>`
 * (≤ 20 chars; falls back to the globally-unique payment id when the
 * project id range would overflow the Chapa limit). Unique by construction —
 * payment ids are primary keys — and enforced by uq_payments_merchant_reference.
 */
function makeMerchantReference(applicationId: number, paymentId: number): string {
  const readable = `scd${applicationId}-${paymentId}`;
  return readable.length <= 20 ? readable : `p${paymentId}`;
}

/** Build the per-attempt browser return URL (frontend payment-return route). */
function buildReturnUrl(paymentId: number): string {
  const base = config.chapaReturnUrl;
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}payment=${paymentId}`;
}

/** Best-effort outbox dispatch after a successful verification (logged). */
async function dispatchAfterSuccess(): Promise<void> {
  try {
    await dispatchOutbox();
  } catch (err) {
    console.error('Payment outbox dispatch failed (will retry on next sweep):', err);
  }
}

/** Release an operation lease without ever masking the caller's error. */
async function releaseLeaseSafe(paymentId: number, token: string): Promise<void> {
  try {
    await repository.releaseLease(paymentId, token);
  } catch (err) {
    // Non-fatal: the lease expires on its own after OPERATION_LEASE_SECONDS.
    console.error(`Payment lease release failed for payment ${paymentId}:`, err);
  }
}

/** Map provider client failures onto HTTP (see settleInitFailure). */
function toInitHttpError(err: unknown): never {
  if (err instanceof ChapaRejectionError) {
    // Definite refusal — handled by settleInitFailure before this point;
    // defensive: never reach here with a rejection.
    throw new AppError(`Payment provider refused the checkout: ${err.message}`, 502);
  }
  if (err instanceof ChapaUnavailableError) {
    throw new AppError(
      `${err.message} — the payment stays open; retry to resume the same attempt.`,
      502,
    );
  }
  throw err;
}

/**
 * Settle a failed hosted-checkout initialization while the fencing token is
 * still held:
 *   - DEFINITE rejection (ChapaRejectionError): no checkout exists → fail
 *     the attempt and return the application to `approved` so the student
 *     gets a clean, retryable state, then surface 502 with the reason,
 *   - AMBIGUOUS (ChapaUnavailableError): keep the payment pending with its
 *     refs — a later retry resumes the identical attempt,
 *   - configuration (AppError 503 from chapa.ts): keep pending, propagate.
 * The lease is released by the caller's finally block.
 */
async function settleInitFailure(
  payment: PaymentRow,
  token: string,
  application: applications.ApplicationRow,
  studentId: number,
  err: unknown,
): Promise<never> {
  if (err instanceof ChapaRejectionError) {
    try {
      await repository.failFromPending(payment.id, token);
    } catch (failErr) {
      // Recovery sweep picks the failed row up (app_synced_at stays NULL).
      console.error(`Payment init rejection settle failed for payment ${payment.id}:`, failErr);
    }
    try {
      if (application.status === 'payment_pending') {
        await applications.changeStatus(application.id, 'approved', undefined, studentId);
      }
    } catch (appErr) {
      // Recovery finishes the return to approved on a later sweep.
      console.error(
        `Payment init rejection could not reopen application ${application.id} (will retry):`,
        appErr,
      );
    }
    throw new AppError(`Payment provider refused the checkout: ${err.message}`, 502);
  }
  toInitHttpError(err);
}

/**
 * Open (or re-open) the hosted checkout for a pending attempt whose refs
 * are already persisted. The fencing token must be held by the caller,
 * which also releases it (finally).
 *
 * Application state on entry: `payment_pending` (the transition already
 * ran). Success → checkout URL persisted → 201-ready result; failure →
 * settleInitFailure (see above).
 */
async function openCheckout(
  payment: PaymentRow,
  token: string,
  application: applications.ApplicationRow,
  studentId: number,
): Promise<{ payment: SafePayment; application: applications.ApplicationRow }> {
  const merchantReference = payment.merchant_reference;
  const idempotencyKey = payment.idempotency_key;
  if (!merchantReference || !idempotencyKey) {
    // Defensive: refs are attached before every openCheckout call.
    throw new Error(`Payment ${payment.id} was opened without attempt references`);
  }

  let init;
  try {
    init = await initializeHosted({
      amountMinor: toMinorUnits(Number(payment.amount)),
      currency: payment.currency,
      merchantReference,
      idempotencyKey, // REUSED verbatim on retry → Chapa deduplicates
      returnUrl: buildReturnUrl(payment.id),
    });
  } catch (err) {
    // settleInitFailure always throws (definite → fail+reopen, ambiguous →
    // 502 keeping the attempt resumable) — returning it narrows `init`.
    return settleInitFailure(payment, token, application, studentId, err);
  }

  try {
    const fresh = await repository.attachProviderRefs(payment.id, token, {
      checkoutUrl: init.checkoutUrl,
      ...(init.reference ? { chapaReference: init.reference } : {}),
    });
    if (!fresh) {
      throw new AppError('Payment attempt was superseded — retry to resume it', 409);
    }
    return { payment: toSafePayment(fresh), application };
  } catch (err) {
    // Attach failure (lease lost / raced): keep the attempt resumable.
    if (err instanceof AppError) throw err;
    console.error(`Payment ${payment.id}: checkout URL could not be persisted:`, err);
    throw new AppError(
      'Checkout was opened but could not be saved — retry to resume the same attempt.',
      502,
    );
  }
}

/**
 * Internal port `initiate(applicationId, studentId)`.
 *
 * Flow: ownership via port (404) → Test-Mode configuration gate (503, before
 * ANY local write) → lazy recovery when the application is stuck in
 * `payment_pending` (crash leftovers) → resume an incomplete attempt (refs
 * persisted, no checkout URL yet) OR `approved`-only gate (409) → heal any
 * stale pending row → INSERT pending payment (unique index; concurrent
 * loser → 409) → persist idempotent attempt refs →
 * `changeStatus(approved → payment_pending)` → Chapa hosted-checkout init →
 * persist the checkout URL → release lease → return.
 * Amount/currency come from server configuration only (never the body).
 * No event is published at initiation.
 */
export async function initiate(
  applicationId: number,
  studentId: number,
): Promise<{ payment: SafePayment; application: applications.ApplicationRow }> {
  // Existence + ownership through the owning component (404 for both).
  let application = await applications.assertOwnership(applicationId, studentId);

  // Fail fast BEFORE any local state change when Test Mode is not
  // configured: the backend starts without credentials, but an attempt must
  // surface a useful 503 instead of creating a stuck pending row.
  assertChapaConfigured();

  // Stuck `payment_pending` (a payment finalized but the transition never
  // confirmed) can be healed here: recovery may return the application to
  // `approved`, unblocking a legitimate retry. Best effort — a recovery
  // failure never masks the original 409.
  if (application.status === 'payment_pending') {
    try {
      await recoverForApplication(application.id);
      application = await applications.assertOwnership(applicationId, studentId);
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 404) throw err;
      console.error(`Lazy payment recovery failed for application ${applicationId}:`, err);
    }
  }

  if (application.status === 'payment_pending') {
    // Resume an attempt whose hosted checkout was never created (crash or
    // ambiguous init). With a checkout URL the student resumes it from the
    // payment panel — a second attempt may never be created
    // (uq_payments_one_pending).
    const pendingRow = await repository.findPendingByApplication(application.id);
    if (pendingRow && !pendingRow.checkout_url) {
      return resumeAttempt(application, pendingRow, studentId);
    }
    if (pendingRow) {
      throw new AppError(
        'A payment is already in progress for this application — resume it from the payment panel',
        409,
      );
    }
    // No pending row: fall through to the precise 409 below.
  }

  // Approved-only gate at this component boundary (the transition table in
  // Application Management would also reject it — this gives a precise 409).
  if (application.status !== 'approved') {
    throw new AppError(
      `Only approved applications can initiate payment (current status: "${application.status}")`,
      409,
    );
  }

  // Self-heal a stale pending row left by an earlier failed compensation.
  // Safe: we just observed `approved`, so any pending row here is orphaned;
  // rows younger than the threshold or currently leased are never touched.
  await repository.failStalePending(application.id, STALE_PENDING_MINUTES);

  // A surviving pending row is either an incomplete fresh attempt (crash
  // before the checkout URL was saved → resume it) or an active checkout
  // (→ 409, the student resumes it from the payment panel).
  const existing = await repository.findPendingByApplication(application.id);
  if (existing) {
    if (!existing.checkout_url) {
      return resumeAttempt(application, existing, studentId);
    }
    throw new AppError('A payment is already pending for this application', 409);
  }

  let payment: PaymentRow;
  try {
    payment = await repository.createPending({
      applicationId: application.id,
      amount: config.paymentFeeAmount, // synthetic demo fee — server config
      currency: config.paymentFeeCurrency,
    });
  } catch (err) {
    // Concurrent initiation: the loser hits uq_payments_one_pending.
    if (isUniqueViolation(err)) {
      throw new AppError('A payment is already pending for this application', 409);
    }
    throw err; // database failure → 500, nothing was written
  }

  // Fencing token carried by the pending row (createPending leased it).
  const token = payment.recovery_token;
  if (!token) {
    // Defensive: repository always sets it; without a token we cannot fence
    // the compensation below, so fail loudly instead of writing unguarded.
    throw new Error(`Pending payment ${payment.id} was created without an operation lease`);
  }

  try {
    // Idempotent attempt refs — persisted BEFORE calling Chapa so an
    // ambiguous failure can always be resumed with the SAME references.
    const withRefs = await repository.attachProviderRefs(payment.id, token, {
      merchantReference: makeMerchantReference(application.id, payment.id),
      idempotencyKey: randomUUID(),
    });
    if (!withRefs) {
      throw new AppError('Payment attempt could not be prepared — retry', 409);
    }

    // Application transition through the owning component's port. On
    // failure, fail our brand-new payment row (token-fenced) so the student
    // can simply retry.
    let updated: applications.ApplicationRow;
    try {
      updated = await applications.changeStatus(
        application.id,
        'payment_pending',
        undefined,
        studentId,
      );
    } catch (err) {
      try {
        await repository.failFromPending(payment.id, token);
      } catch (failErr) {
        console.error(
          `Payment initiation compensation failed for payment ${payment.id}:`,
          failErr,
        );
      }
      throw err;
    }

    return await openCheckout(withRefs, token, updated, studentId);
  } finally {
    await releaseLeaseSafe(payment.id, token);
  }
}

/**
 * Resume an incomplete attempt: refs may be missing (crash before they were
 * stored), the application may still be `approved` (crash before the
 * transition) — both are completed here, then the SAME idempotency key opens
 * (or re-opens) the hosted checkout. The lease is claimed for the whole
 * operation and always released.
 */
async function resumeAttempt(
  application: applications.ApplicationRow,
  row: PaymentRow,
  studentId: number,
): Promise<{ payment: SafePayment; application: applications.ApplicationRow }> {
  const token = await repository.claimPendingOperation(row.id);
  if (!token) {
    throw new AppError('Payment is already being processed by another request', 409);
  }

  try {
    let current = row;
    if (!row.merchant_reference || !row.idempotency_key) {
      const attached = await repository.attachProviderRefs(row.id, token, {
        merchantReference: makeMerchantReference(application.id, row.id),
        idempotencyKey: randomUUID(),
      });
      if (!attached) {
        throw new AppError('Payment attempt was superseded — retry', 409);
      }
      current = attached;
    }

    // Finish the transition when this attempt crashed before it ran.
    let appAfter = application;
    if (application.status === 'approved') {
      try {
        appAfter = await applications.changeStatus(
          application.id,
          'payment_pending',
          undefined,
          studentId,
        );
      } catch (err) {
        try {
          await repository.failFromPending(row.id, token);
        } catch (failErr) {
          console.error(`Payment resume compensation failed for payment ${row.id}:`, failErr);
        }
        throw err;
      }
    }

    return await openCheckout(current, token, appAfter, studentId);
  } finally {
    await releaseLeaseSafe(row.id, token);
  }
}

/** Result of a verification: local state + what the provider reported. */
export type VerifyResult = VerificationApplyResult;

/**
 * Internal port `verify(paymentId, studentId)` — ask Chapa for the
 * AUTHORITATIVE status of one payment and apply it (owner students only;
 * routes enforce the role). The browser return parameters are never
 * trusted: only the API answer moves state.
 *
 * Flow: load (404) → ownership via port (404) → payments without Chapa
 * refs return their recorded state (historical rows) → Chapa verify
 * (network problems → 502 retryable) → lazy recovery for a final payment
 * → applyVerification (idempotent; 409 on mismatch/conflict) → best-effort
 * outbox dispatch when something changed.
 *
 * NOT_FOUND (reference unknown to Chapa) leaves the payment pending: the
 * attempt simply has not reached the provider (yet) — ambiguous, never
 * proof of failure. The reconciliation sweep retries the same reference on
 * later passes; only a verified terminal provider state fails the attempt.
 */
export async function verify(paymentId: number, studentId: number): Promise<VerifyResult> {
  let payment = await repository.findById(paymentId);
  if (!payment) {
    throw new AppError('Payment not found', 404);
  }

  // Ownership through the Application Management port: another student's
  // payment is reported as 404 (never 403), matching Document Management.
  const application = await applications.assertOwnership(
    payment.application_id,
    studentId,
  );
  void application; // ownership only — applyVerification re-reads the row

  // No Chapa attempt (historical mock-era row): nothing to ask the provider.
  if (!payment.merchant_reference) {
    if (payment.status !== 'pending') {
      try {
        await recoverOneById(payment.id);
      } catch (err) {
        console.error(`Lazy payment recovery failed for payment ${payment.id}:`, err);
      }
      const fresh = (await repository.findById(payment.id)) ?? payment;
      const app = await applications.getById(fresh.application_id);
      await dispatchAfterSuccess();
      return {
        payment: toSafePayment(fresh),
        application: app,
        providerStatus: fresh.status.toUpperCase(),
        changed: false,
      };
    }
    throw new AppError('This payment was not initialized with the payment provider', 409);
  }

  // Authoritative provider answer (AMBIGUOUS problems → 502, retryable).
  let verification: ChapaVerification;
  try {
    verification = await verifyPayment(payment.merchant_reference);
  } catch (err) {
    if (err instanceof ChapaUnavailableError) {
      throw new AppError(`${err.message} — try again shortly.`, 502);
    }
    throw err;
  }

  // Lazy-finish an interrupted transition BEFORE interpreting a final row.
  let recovered = false;
  if (payment.status !== 'pending') {
    try {
      await recoverOneById(payment.id);
      recovered = true;
    } catch (err) {
      console.error(`Lazy payment recovery failed for payment ${payment.id}:`, err);
    }
    payment = (await repository.findById(payment.id)) ?? payment;
  }

  const result = await applyVerification(payment, verification);
  if (result.changed || recovered) {
    await dispatchAfterSuccess();
  }
  return result;
}

/**
 * Internal port `list(applicationId, userId, role)` — payment history.
 * Students see only their own application's records (404 otherwise);
 * registrars may view records for any existing application (404 if the
 * application does not exist).
 */
export async function list(
  applicationId: number,
  userId: number,
  role: Role,
): Promise<SafePayment[]> {
  if (role === 'registrar') {
    await applications.getById(applicationId); // 404 when missing
  } else {
    await applications.assertOwnership(applicationId, userId); // 404 when missing/not yours
  }
  const payments = await repository.listByApplication(applicationId);
  return payments.map(toSafePayment);
}

/**
 * Internal port `getReceipt(paymentId, userId, role)` — the persistent
 * payment receipt. Authorization mirrors `list`: registrars may read any
 * payment; students only their own (foreign → 404, never 403).
 *
 * Every field comes from the PERSISTED row + application (verified data
 * only — nothing is computed from browser redirect parameters): the local
 * registration fee is reported separately from the verified Chapa service
 * fee, and `totalCharged` (fee + service fee = the provider's gross) is
 * only reported once the payment is confirmed. A payment that was never
 * verified as SUCCESS returns its real status with null paidAt/total —
 * no confirmed receipt is produced for it.
 */
export async function getReceipt(
  paymentId: number,
  userId: number,
  role: Role,
): Promise<PaymentReceipt> {
  const payment = await repository.findById(paymentId);
  if (!payment) {
    throw new AppError('Payment not found', 404);
  }
  const application = await applications.getById(payment.application_id); // 404 when missing
  if (role !== 'registrar') {
    await applications.assertOwnership(payment.application_id, userId); // 404 when missing/not yours
  }

  const studentName = (await getUserName(application.student_id)) ?? '—';
  const currency = payment.currency;
  const registrationFee = { amount: Number(payment.amount), currency };
  const serviceFee =
    payment.service_fee_minor !== null
      ? { amount: payment.service_fee_minor / 100, currency }
      : null;
  const confirmed = payment.status === 'confirmed';

  return {
    receiptNumber: `SCD-PAY-${payment.id}`,
    status: payment.status,
    paymentId: payment.id,
    applicationId: payment.application_id,
    studentName,
    programName: application.program_name,
    registrationFee,
    serviceFee,
    // Gross the provider charged — only meaningful once Chapa confirmed
    // SUCCESS (registration fee + verified service fee, never recalculated
    // from anything the browser sent).
    totalCharged: confirmed
      ? { amount: registrationFee.amount + (serviceFee?.amount ?? 0), currency }
      : null,
    currency,
    paidAt: payment.confirmed_at ? new Date(payment.confirmed_at).toISOString() : null,
    paymentMethod: payment.payment_method,
    merchantReference: payment.merchant_reference,
    chapaReference: payment.chapa_reference,
    txId: payment.tx_id,
    createdAt: new Date(payment.created_at).toISOString(),
  };
}
