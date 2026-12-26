/**
 * Payment Adapter component — persistence layer.
 *
 * Owns ALL reads/writes of the `payments`, `payment_outbox` and
 * `payment_recovery_issues` tables; no other component writes them, and this
 * component never writes `applications` or `application_status_history`
 * (those go through Application Management's `changeStatus` port). All SQL
 * is parameterized.
 *
 * Concurrency notes:
 *   - `createPending` relies on the partial unique index
 *     `uq_payments_one_pending` (migration 002): a concurrent duplicate
 *     INSERT raises unique violation (SQLSTATE 23505), which the service
 *     translates to HTTP 409.
 *   - SHARED FENCING-TOKEN OPERATION LEASE (migration 003): both the
 *     verification path (`claimPendingOperation`) and the recovery sweep
 *     (`claimRecoveryOperation`) must claim a payment before writing to it.
 *     The claim sets `recovery_token` + `recovery_lease_until`; EVERY
 *     subsequent write (finalize, compensate, markSynced, release) is
 *     conditional on holding that exact token, so a stale worker whose lease
 *     expired can never overwrite a newer worker's result.
 *   - `finalizeWithOutbox` runs the pending → final UPDATE and the outbox
 *     INSERT in ONE transaction: either the payment is final AND its
 *     `payment.confirmed` event is durably queued, or neither happened.
 *   - Every status change is CONDITIONAL (`WHERE status = … AND
 *     recovery_token = …`), so two simultaneous confirmations can never both
 *     win: the loser receives null → 409, no second transition, no event.
 */
import { query, withTransaction } from '../../core/db';
import { FinalStatus, OutboxRow, PaymentRow, RecoveryIssueRow } from './types';

const PAYMENT_COLUMNS =
  'id, application_id, amount, currency, status, tx_id, created_at, confirmed_at, ' +
  'app_synced_at, recovery_token, recovery_lease_until, ' +
  'merchant_reference, idempotency_key, checkout_url, chapa_reference, ' +
  'service_fee_minor, payment_method';

const OUTBOX_COLUMNS =
  'id, payment_id, event_name, payload, delivered_at, attempts, last_error, ' +
  'next_attempt_at, delivery_lease_until, delivery_token, created_at';

/** Operation lease duration (seconds) shared by verification path + recovery. */
export const OPERATION_LEASE_SECONDS = 30;
/** Outbox delivery lease duration (seconds) per dispatch attempt. */
export const DELIVERY_LEASE_SECONDS = 30;

export interface CreatePendingInput {
  applicationId: number;
  amount: number;
  currency: string;
  /**
   * Optional transaction id. Chapa payments are created with NULL (filled
   * in from the provider reference when the payment is confirmed); legacy
   * mock rows kept their generated ids.
   */
  txId?: string | null;
}

/**
 * Insert a pending payment carrying a fresh operation lease (token + expiry)
 * so the initiator can later fail/release exactly this row (fencing token).
 * Chapa attempt references (merchant_reference / idempotency_key) are added
 * afterwards via attachProviderRefs while this lease is held.
 * Throws on unique violation (23505) when another pending payment already
 * exists for this application — the service maps that to 409. `amount` and
 * `currency` come from server configuration only.
 */
export async function createPending(input: CreatePendingInput): Promise<PaymentRow> {
  const { rows } = await query<PaymentRow>(
    `INSERT INTO payments (application_id, amount, currency, status, tx_id,
                           recovery_token, recovery_lease_until)
     VALUES ($1, $2, $3, 'pending', $4,
             gen_random_uuid(), now() + make_interval(secs => $5))
     RETURNING ${PAYMENT_COLUMNS}`,
    [
      input.applicationId,
      input.amount,
      input.currency,
      input.txId ?? null,
      OPERATION_LEASE_SECONDS,
    ],
  );
  return rows[0];
}

/** Find one payment by primary key (ownership is checked via the port). */
export async function findById(id: number): Promise<PaymentRow | null> {
  const { rows } = await query<PaymentRow>(
    `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/** All payments for an application, oldest first (payment history). */
export async function listByApplication(applicationId: number): Promise<PaymentRow[]> {
  const { rows } = await query<PaymentRow>(
    `SELECT ${PAYMENT_COLUMNS} FROM payments
      WHERE application_id = $1
      ORDER BY id ASC`,
    [applicationId],
  );
  return rows;
}

/**
 * The ACTIVE pending payment of an application (at most one — guaranteed by
 * uq_payments_one_pending), or null. Used by initiate to resume an
 * incomplete hosted-checkout attempt instead of failing the student.
 */
export async function findPendingByApplication(
  applicationId: number,
): Promise<PaymentRow | null> {
  const { rows } = await query<PaymentRow>(
    `SELECT ${PAYMENT_COLUMNS} FROM payments
      WHERE application_id = $1 AND status = 'pending'
      ORDER BY id ASC
      LIMIT 1`,
    [applicationId],
  );
  return rows[0] ?? null;
}

/**
 * Look up one payment by its Chapa merchant_reference (webhook routing).
 * Matches pending AND final rows — a retried webhook for an already-final
 * payment must still find it (idempotent processing).
 */
export async function findByMerchantReference(
  merchantReference: string,
): Promise<PaymentRow | null> {
  const { rows } = await query<PaymentRow>(
    `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE merchant_reference = $1`,
    [merchantReference],
  );
  return rows[0] ?? null;
}

/** Columns attachProviderRefs may write (all Chapa attempt bookkeeping). */
export interface ProviderRefsPatch {
  merchantReference?: string | null;
  idempotencyKey?: string | null;
  checkoutUrl?: string | null;
  chapaReference?: string | null;
  txId?: string | null;
  /** Verified service fee in cents (receipt data, migration 007). */
  serviceFeeMinor?: number;
  /** Provider payment method (receipt data, migration 007). */
  paymentMethod?: string;
}

/**
 * Persist Chapa attempt bookkeeping on a PENDING payment while holding the
 * fencing token (attempt refs before init, checkout URL after init, provider
 * transaction id at confirmation). Conditional on status='pending' AND the
 * exact token — a stale worker can never overwrite a newer one's refs.
 * Returns null when any guard fails (not ours / not pending anymore).
 */
export async function attachProviderRefs(
  id: number,
  token: string,
  patch: ProviderRefsPatch,
): Promise<PaymentRow | null> {
  const assignments: string[] = [];
  const params: unknown[] = [id, token];
  const add = (column: string, value: unknown): void => {
    params.push(value);
    assignments.push(`${column} = $${params.length}`);
  };
  if (patch.merchantReference !== undefined) add('merchant_reference', patch.merchantReference);
  if (patch.idempotencyKey !== undefined) add('idempotency_key', patch.idempotencyKey);
  if (patch.checkoutUrl !== undefined) add('checkout_url', patch.checkoutUrl);
  if (patch.chapaReference !== undefined) add('chapa_reference', patch.chapaReference);
  if (patch.txId !== undefined) add('tx_id', patch.txId);
  if (patch.serviceFeeMinor !== undefined) add('service_fee_minor', patch.serviceFeeMinor);
  if (patch.paymentMethod !== undefined) add('payment_method', patch.paymentMethod);
  if (assignments.length === 0) return findById(id);

  const { rows } = await query<PaymentRow>(
    `UPDATE payments
        SET ${assignments.join(', ')}
      WHERE id = $1
        AND status = 'pending'
        AND recovery_token = $2::uuid
      RETURNING ${PAYMENT_COLUMNS}`,
    params,
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Shared fencing-token operation lease
// ---------------------------------------------------------------------------

/**
 * Claim the operation lease on a PENDING payment (mock-gateway path).
 * Returns the fencing token, or null when the payment is not pending, is
 * already application-synced, or another worker currently holds the lease.
 */
export async function claimPendingOperation(id: number): Promise<string | null> {
  const { rows } = await query<{ recovery_token: string }>(
    `UPDATE payments
        SET recovery_token = gen_random_uuid(),
            recovery_lease_until = now() + make_interval(secs => $2)
      WHERE id = $1
        AND status = 'pending'
        AND app_synced_at IS NULL
        AND (recovery_lease_until IS NULL OR recovery_lease_until <= now())
      RETURNING recovery_token`,
    [id, OPERATION_LEASE_SECONDS],
  );
  return rows[0]?.recovery_token ?? null;
}

/**
 * Claim the operation lease on a FINAL payment (recovery sweep path).
 * Returns the fencing token, or null when the payment is pending, already
 * application-synced, or leased by another worker.
 */
export async function claimRecoveryOperation(id: number): Promise<string | null> {
  const { rows } = await query<{ recovery_token: string }>(
    `UPDATE payments
        SET recovery_token = gen_random_uuid(),
            recovery_lease_until = now() + make_interval(secs => $2)
      WHERE id = $1
        AND status <> 'pending'
        AND app_synced_at IS NULL
        AND (recovery_lease_until IS NULL OR recovery_lease_until <= now())
      RETURNING recovery_token`,
    [id, OPERATION_LEASE_SECONDS],
  );
  return rows[0]?.recovery_token ?? null;
}

/**
 * Release the operation lease without syncing (done with this payment for
 * now). No-op when another worker owns the token or the payment is already
 * synced — both mean "not ours to release".
 */
export async function releaseLease(id: number, token: string): Promise<boolean> {
  const { rowCount } = await query(
    `UPDATE payments
        SET recovery_token = NULL,
            recovery_lease_until = NULL
      WHERE id = $1
        AND recovery_token = $2::uuid
        AND app_synced_at IS NULL`,
    [id, token],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Mark the payment's application transition as confirmed (synced). Clears
 * the lease in the same conditional UPDATE. Returns false when the token is
 * stale or the payment was already synced (idempotent).
 */
export async function markSynced(id: number, token: string): Promise<boolean> {
  const { rowCount } = await query(
    `UPDATE payments
        SET app_synced_at = now(),
            recovery_token = NULL,
            recovery_lease_until = NULL
      WHERE id = $1
        AND recovery_token = $2::uuid
        AND app_synced_at IS NULL`,
    [id, token],
  );
  return (rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Finalisation / compensation (both token-fenced)
// ---------------------------------------------------------------------------

/**
 * Conditional pending → final transition PLUS the outbox INSERT, in ONE
 * transaction (atomic: final payment ⇔ queued event, for `confirmed`).
 * For failure/cancel no outbox row is created (no event is ever published).
 *
 * Returns null when the conditional UPDATE matched nothing (already final,
 * or the fencing token is stale) — the transaction is rolled back, so no
 * outbox row can be orphaned. `buildPayload` receives the UPDATE's RETURNING
 * row so the event payload is built from the exact persisted values
 * (confirmed_at included) by the service layer.
 */
export async function finalizeWithOutbox(
  id: number,
  token: string,
  next: FinalStatus,
  buildPayload: (row: PaymentRow) => Record<string, unknown>,
): Promise<PaymentRow | null> {
  // withTransaction: COMMIT on success, ROLLBACK on any error — so a null
  // UPDATE result (no rows matched) commits an empty transaction, and a
  // failed outbox INSERT rolls the finalisation back with it.
  return withTransaction(async (client) => {
    // Explicit ::payment_status casts keep PostgreSQL's parameter-type
    // deduction consistent (otherwise error 42P08 — see migration notes).
    const { rows } = await client.query<PaymentRow>(
      `UPDATE payments
          SET status = $2::payment_status,
              confirmed_at = CASE WHEN $2::payment_status = 'confirmed' THEN now() ELSE confirmed_at END
        WHERE id = $1 AND status = 'pending' AND recovery_token = $3::uuid
        RETURNING ${PAYMENT_COLUMNS}`,
      [id, next, token],
    );
    const updated = rows[0];
    if (!updated) return null; // conditional guard failed → nothing written

    if (next === 'confirmed') {
      const payload = buildPayload(updated);
      await client.query(
        `INSERT INTO payment_outbox (payment_id, event_name, payload)
         VALUES ($1, 'payment.confirmed', $2::jsonb)`,
        [id, JSON.stringify(payload)],
      );
    }
    return updated;
  });
}

/**
 * Compensation: revert a token-fenced final payment back to pending when the
 * follow-up application transition failed, AND delete its undelivered outbox
 * row in the same transaction (no event may ever be delivered for a payment
 * that was rolled back). Conditional on: holding the token, being in the
 * exact `from` status, and NOT being application-synced (a synced payment's
 * transition already happened — reverting would desync reality).
 * Returns null when any guard fails (stale token / already moved on).
 */
export async function compensate(
  id: number,
  token: string,
  from: FinalStatus,
): Promise<PaymentRow | null> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<PaymentRow>(
      `UPDATE payments
          SET status = 'pending',
              confirmed_at = CASE WHEN $2::payment_status = 'confirmed' THEN NULL ELSE confirmed_at END
        WHERE id = $1
          AND status = $2::payment_status
          AND recovery_token = $3::uuid
          AND app_synced_at IS NULL
        RETURNING ${PAYMENT_COLUMNS}`,
      [id, from, token],
    );
    const reverted = rows[0];
    if (!reverted) return null;
    // Only undelivered rows: a delivered event stays delivered (at-least-once
    // already happened and must not be un-sent).
    await client.query(
      `DELETE FROM payment_outbox WHERE payment_id = $1 AND delivered_at IS NULL`,
      [id],
    );
    return reverted;
  });
}

/**
 * Initiation compensation: fail a brand-new pending payment (fenced by the
 * token createPending set) when the application's payment_pending transition
 * failed, so the student can simply retry. Conditional on status='pending'
 * — if a concurrent mock-gateway result already moved it, this is a no-op.
 */
export async function failFromPending(id: number, token: string): Promise<PaymentRow | null> {
  const { rows } = await query<PaymentRow>(
    `UPDATE payments
        SET status = 'failed',
            recovery_token = NULL,
            recovery_lease_until = NULL
      WHERE id = $1 AND status = 'pending' AND recovery_token = $2::uuid
      RETURNING ${PAYMENT_COLUMNS}`,
    [id, token],
  );
  return rows[0] ?? null;
}

/**
 * Self-healing for the rare partial failure where an initiation's
 * compensation could not run (database died between INSERT and cleanup),
 * leaving a stale pending row while the application is still `approved`.
 *
 * Only rows older than `olderThanMinutes` AND not currently leased are
 * failed: fresh or leased pending rows are never touched, so a concurrent
 * initiation race cannot delete a payment that a competing request just
 * created and is still working on. The service calls this only after it has
 * observed the application in `approved` status (via the Application
 * Management port), where any pending payment is by definition stale.
 */
export async function failStalePending(
  applicationId: number,
  olderThanMinutes: number,
): Promise<number> {
  const { rowCount } = await query(
    `UPDATE payments
        SET status = 'failed',
            recovery_token = NULL,
            recovery_lease_until = NULL
      WHERE application_id = $1
        AND status = 'pending'
        AND app_synced_at IS NULL
        AND (recovery_lease_until IS NULL OR recovery_lease_until <= now())
        AND created_at < now() - make_interval(mins => $2)`,
    [applicationId, olderThanMinutes],
  );
  return rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// Recovery sweep queries
// ---------------------------------------------------------------------------

/**
 * Final payments whose application transition still needs to be confirmed
 * (`app_synced_at IS NULL`), with a free lease, no recorded issue, and —
 * when `applicationId` is given — belonging to that application (used by the
 * lazy recovery hooks on the verify / initiate retry paths).
 */
export async function listRecoveryCandidates(
  limit = 20,
  applicationId?: number,
): Promise<PaymentRow[]> {
  const { rows } = await query<PaymentRow>(
    `SELECT p.${PAYMENT_COLUMNS.split(', ').join(', p.')}
       FROM payments p
       LEFT JOIN payment_recovery_issues i ON i.payment_id = p.id
      WHERE p.status <> 'pending'
        AND p.app_synced_at IS NULL
        AND (p.recovery_lease_until IS NULL OR p.recovery_lease_until <= now())
        AND i.payment_id IS NULL
        AND ($2::bigint IS NULL OR p.application_id = $2)
      ORDER BY p.id ASC
      LIMIT $1`,
    [limit, applicationId ?? null],
  );
  return rows;
}

/**
 * Pending payments that carry Chapa attempt references and are old enough
 * that no initialization request can still be in flight (age threshold),
 * with a free lease — candidates for provider reconciliation (verify the
 * authoritative status when a webhook never arrived or an init ended
 * ambiguously). See recovery.reconcilePendingPayments.
 */
export async function listPendingReconciliationCandidates(
  limit = 20,
  olderThanSeconds = 60,
): Promise<PaymentRow[]> {
  const { rows } = await query<PaymentRow>(
    `SELECT ${PAYMENT_COLUMNS} FROM payments
      WHERE status = 'pending'
        AND app_synced_at IS NULL
        AND merchant_reference IS NOT NULL
        AND (recovery_lease_until IS NULL OR recovery_lease_until <= now())
        AND created_at < now() - make_interval(secs => $2)
      ORDER BY id ASC
      LIMIT $1`,
    [limit, olderThanSeconds],
  );
  return rows;
}

/**
 * Record that a payment could not be application-synced (unexpected
 * application status / missing application). One row per payment — the first
 * (original) failure detail wins; later attempts are no-ops.
 *
 * FENCED by the caller's recovery token: the INSERT ... SELECT only matches
 * while the payment is still unsynchronized (`app_synced_at IS NULL`) AND
 * still carries THIS worker's `recovery_token`. A stale worker whose lease
 * was reclaimed, or a payment another worker already synced, therefore
 * cannot create an issue row (returns false). `application_id` and
 * `payment_status` are read from the fenced payments row itself so the
 * issue always matches the persisted state.
 */
export async function markRecoveryIssue(
  payment: PaymentRow,
  token: string,
  appStatus: string,
  detail: string,
): Promise<boolean> {
  const { rowCount } = await query(
    `INSERT INTO payment_recovery_issues
       (payment_id, application_id, payment_status, app_status, detail)
     SELECT p.id, p.application_id, p.status, $2, $3
       FROM payments p
      WHERE p.id = $1
        AND p.app_synced_at IS NULL
        AND p.recovery_token = $4::uuid
     ON CONFLICT (payment_id) DO NOTHING`,
    [payment.id, appStatus, detail, token],
  );
  return (rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Outbox dispatch queries (at-least-once delivery)
// ---------------------------------------------------------------------------

/**
 * Undelivered outbox rows whose payment IS application-synced (the
 * precondition for ever publishing `payment.confirmed`), whose retry time
 * has come, and whose delivery lease is free.
 */
export async function listOutboxCandidates(limit = 20): Promise<OutboxRow[]> {
  const { rows } = await query<OutboxRow>(
    `SELECT o.${OUTBOX_COLUMNS.split(', ').join(', o.')}
       FROM payment_outbox o
       JOIN payments p ON p.id = o.payment_id
      WHERE o.delivered_at IS NULL
        AND p.app_synced_at IS NOT NULL
        AND o.next_attempt_at <= now()
        AND (o.delivery_lease_until IS NULL OR o.delivery_lease_until <= now())
      ORDER BY o.id ASC
      LIMIT $1`,
    [limit],
  );
  return rows;
}

/**
 * Claim one outbox row for delivery: sets a delivery lease/token and counts
 * the attempt. Re-verifies inside the UPDATE that the payment is still
 * application-synced (a compensation that raced us deletes undelivered rows,
 * so this also guards against delivering a rolled-back payment).
 * Returns null when the row is gone, delivered, synced-away, or leased.
 */
export async function claimOutboxDelivery(id: number): Promise<OutboxRow | null> {
  const { rows } = await query<OutboxRow>(
    `UPDATE payment_outbox o
        SET delivery_token = gen_random_uuid(),
            delivery_lease_until = now() + make_interval(secs => $2),
            attempts = o.attempts + 1
       FROM payments p
      WHERE o.id = $1
        AND p.id = o.payment_id
        AND p.app_synced_at IS NOT NULL
        AND o.delivered_at IS NULL
        AND (o.delivery_lease_until IS NULL OR o.delivery_lease_until <= now())
      RETURNING o.${OUTBOX_COLUMNS.split(', ').join(', o.')}`,
    [id, DELIVERY_LEASE_SECONDS],
  );
  return rows[0] ?? null;
}

/** Mark a delivered event (only while still holding the delivery token). */
export async function markOutboxDelivered(id: number, token: string): Promise<boolean> {
  const { rowCount } = await query(
    `UPDATE payment_outbox
        SET delivered_at = now(),
            delivery_token = NULL,
            delivery_lease_until = NULL,
            last_error = NULL
      WHERE id = $1 AND delivery_token = $2::uuid AND delivered_at IS NULL`,
    [id, token],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Release a failed delivery attempt for retry: clear the lease, record the
 * reason and schedule the next attempt after `retryInSeconds` of backoff.
 */
export async function markOutboxRetry(
  id: number,
  token: string,
  error: string,
  retryInSeconds: number,
): Promise<boolean> {
  const { rowCount } = await query(
    `UPDATE payment_outbox
        SET delivery_token = NULL,
            delivery_lease_until = NULL,
            last_error = $2,
            next_attempt_at = now() + make_interval(secs => $3)
      WHERE id = $1 AND delivery_token = $4::uuid AND delivered_at IS NULL`,
    [id, error, retryInSeconds, token],
  );
  return (rowCount ?? 0) > 0;
}
