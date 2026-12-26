/**
 * Payment Adapter component — shared types.
 *
 * Owns the `payments` table rows. The payment lifecycle (Chapa Test Mode
 * hosted checkout — never real money):
 *
 *   pending ──verify SUCCESS──▶ confirmed   (application: payment_pending → registered)
 *      │──FAILED/INCOMPLETE/BLOCKED──▶ failed      (application: payment_pending → approved)
 *      └──CANCELLED──────────────────▶ cancelled   (application: payment_pending → approved)
 *
 * PENDING / AUTH_NEEDED leave the payment pending (the student resumes the
 * hosted checkout). A failed or cancelled payment can be retried: a new
 * pending payment may be initiated while the application is (back in)
 * `approved`. The partial unique index `uq_payments_one_pending` guarantees
 * at most one ACTIVE pending payment per application at any time.
 */

/** Persistent payment statuses (migration 001 + 002). */
export type PaymentStatus = 'pending' | 'confirmed' | 'failed' | 'cancelled';

/** Payment statuses a pending payment may transition to. */
export type FinalStatus = 'confirmed' | 'failed' | 'cancelled';

/** Raw `payments` row as returned by PostgreSQL (amount is NUMERIC → string). */
export interface PaymentRow {
  id: number;
  application_id: number;
  amount: string | number;
  currency: string;
  status: PaymentStatus;
  tx_id: string | null;
  created_at: Date | string;
  confirmed_at: Date | string | null;
  /** Set once the application transition is confirmed (NULL = needs sync). */
  app_synced_at: Date | string | null;
  /** Fencing token of the current operation lease (NULL = unleased). */
  recovery_token: string | null;
  /** Expiry of the shared operation lease (init/verify path + recovery). */
  recovery_lease_until: Date | string | null;
  /** Our idempotent reference sent to Chapa (≤ 20 chars; migration 006). */
  merchant_reference: string | null;
  /** Idempotency-Key used for the init call — reused verbatim on retry. */
  idempotency_key: string | null;
  /** Hosted-checkout URL persisted so the student can resume (migration 006). */
  checkout_url: string | null;
  /** Provider-side payment reference when revealed by verify (migration 006). */
  chapa_reference: string | null;
  /** Verified Chapa service fee in cents, stored at finalization (migration 007). */
  service_fee_minor: number | null;
  /** Provider-reported payment method (telebirr/card/…), migration 007. */
  payment_method: string | null;
}

/**
 * Target application status for each final payment status — the contract the
 * recovery sweep uses to finish an interrupted verification transition:
 *   confirmed → registered, failed/cancelled → approved.
 */
export const APP_TARGET_BY_PAYMENT: Record<FinalStatus, 'registered' | 'approved'> = {
  confirmed: 'registered',
  failed: 'approved',
  cancelled: 'approved',
};

/**
 * Safe payment DTO returned over HTTP — internal columns only, never any
 * secret configuration or raw database internals. `checkoutUrl` is the
 * Chapa hosted-checkout link (only while the payment is pending).
 */
export interface SafePayment {
  id: number;
  applicationId: number;
  amount: number;
  currency: string;
  status: PaymentStatus;
  txId: string | null;
  createdAt: string;
  confirmedAt: string | null;
  checkoutUrl: string | null;
}

/** Money value in major units + currency (receipt lines). */
export interface ReceiptMoney {
  amount: number;
  currency: string;
}

/**
 * Persistent payment receipt (GET /api/payments/:paymentId/receipt) —
 * every financial value comes from the PERSISTED, provider-verified row:
 * the local registration fee (never overwritten by the gross total), the
 * verified Chapa service fee when stored, and the references kept apart
 * (our merchant_reference vs the actual chapa_reference). `totalCharged`
 * is only reported for a CONFIRMED payment (registration fee + verified
 * service fee, mirroring the provider's gross amount).
 */
export interface PaymentReceipt {
  /** Internal receipt number, e.g. SCD-PAY-801 (server-generated). */
  receiptNumber: string;
  status: PaymentStatus;
  paymentId: number;
  applicationId: number;
  studentName: string;
  programName: string;
  registrationFee: ReceiptMoney;
  /** Chapa's verified fee — null when the provider never reported one. */
  serviceFee: ReceiptMoney | null;
  /** Registration fee + service fee; only for confirmed payments. */
  totalCharged: ReceiptMoney | null;
  currency: string;
  /** Confirmation time (null until the provider verified SUCCESS). */
  paidAt: string | null;
  /** Provider payment method (telebirr / card / …) when available. */
  paymentMethod: string | null;
  merchantReference: string | null;
  /** The ACTUAL Chapa reference (HCVi…), separate from ours. */
  chapaReference: string | null;
  txId: string | null;
  createdAt: string;
}

function toIso(value: Date | string | null | undefined): string {
  if (value === null || value === undefined) return new Date().toISOString();
  return new Date(value).toISOString();
}

/** Map a row to the safe public representation (NUMERIC → number). */
export function toSafePayment(row: PaymentRow): SafePayment {
  return {
    id: row.id,
    applicationId: row.application_id,
    amount: Number(row.amount),
    currency: row.currency,
    status: row.status,
    txId: row.tx_id,
    createdAt: toIso(row.created_at),
    confirmedAt: row.confirmed_at ? toIso(row.confirmed_at) : null,
    // The hosted-checkout link is only meaningful while payment is pending.
    checkoutUrl: row.status === 'pending' ? row.checkout_url : null,
  };
}

/** Raw `payment_outbox` row (JSONB payload arrives as a plain object). */
export interface OutboxRow {
  id: number;
  payment_id: number;
  event_name: string;
  payload: Record<string, unknown>;
  delivered_at: Date | string | null;
  attempts: number;
  last_error: string | null;
  next_attempt_at: Date | string;
  delivery_lease_until: Date | string | null;
  delivery_token: string | null;
  created_at: Date | string;
}

/** Raw `payment_recovery_issues` row (payments that could not be synced). */
export interface RecoveryIssueRow {
  payment_id: number;
  application_id: number;
  payment_status: PaymentStatus;
  app_status: string;
  detail: string;
  created_at: Date | string;
}
