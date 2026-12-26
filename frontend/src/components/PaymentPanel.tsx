/**
 * Payment panel — Payment Adapter component endpoints (Chapa Test Mode).
 *
 * Shown for approved / payment_pending / registered applications:
 * - approved          → configured fee + "Pay registration fee" opens the
 *                       Chapa hosted checkout (browser redirect)
 * - payment_pending   → pending attempt: "Continue to Chapa checkout"
 *                       (resume / AUTH_NEEDED) and "Check payment status"
 *                       (backend verification — browser params never trusted)
 * - registered        → confirmed receipt (amount, tx id, confirmed time)
 * - every state       → payment history for this application
 *
 * A verified terminal failure (failed / cancelled) reopens the application
 * to `approved`, so the pay button returns — retry is only possible after
 * the backend verified the failure. Amounts, currency and transaction ids
 * are always server-generated; the panel only displays them.
 */
import { useState } from 'react';
import { ApiError } from '../api/client';
import { initiatePayment, listPayments, verifyPayment } from '../api/payments';
import { ErrorNotice, Loading } from './Feedback';
import { useResource } from '../hooks/useResource';
import { formatAmount, formatDate } from '../format';
import { navigate } from '../router';
import type { ApplicationStatus, PaymentStatus, SafePayment } from '../types';

const PAYMENT_LABELS: Record<PaymentStatus, string> = {
  pending: 'Pending',
  confirmed: 'Paid',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

interface PaymentPanelProps {
  applicationId: number;
  status: ApplicationStatus;
  /** Parent refreshes the application + history after any payment change. */
  onApplicationChanged?: () => void;
  /**
   * Registrar view (Task 12): show amounts/history/receipt only — no pay,
   * resume or verify controls (those routes are student-only, 403).
   */
  readOnly?: boolean;
}

export default function PaymentPanel({
  applicationId,
  status,
  onApplicationChanged,
  readOnly = false,
}: PaymentPanelProps) {
  const { data, error, reload } = useResource(async (signal) => {
    return listPayments(applicationId, signal);
  });
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const payments = data?.payments ?? [];
  const fee = data?.fee ?? null;
  const pending = payments.find((payment) => payment.status === 'pending') ?? null;
  const confirmed =
    payments.find((payment) => payment.status === 'confirmed') ?? null;
  // The pay button is the only thing that replaces an empty payment list
  // for students; read-only (registrar) views show the empty note instead.
  const showPayAction = !readOnly && status === 'approved' && pending === null;

  /** Open the Chapa hosted checkout for a pending attempt (or a new one). */
  function openCheckout(checkoutUrl: string): void {
    window.location.href = checkoutUrl;
  }

  function handleInitiate(): void {
    setActionError(null);
    setNotice(null);
    setBusy(true);
    void initiatePayment(applicationId)
      .then((result) => {
        if (result.payment.checkoutUrl) {
          openCheckout(result.payment.checkoutUrl);
          return;
        }
        // Ambiguous init: attempt stays pending without a URL — refresh so
        // the pending card (with its resume controls) appears.
        reload();
        onApplicationChanged?.();
        setNotice('The payment could not be opened yet — use "Check payment status" below.');
      })
      .catch((err: unknown) => {
        setActionError(
          err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.',
        );
      })
      .finally(() => setBusy(false));
  }

  /** Ask the backend to verify against Chapa and apply the authoritative result. */
  function handleVerify(payment: SafePayment): void {
    setActionError(null);
    setNotice(null);
    setBusy(true);
    void verifyPayment(payment.id)
      .then((result) => {
        reload();
        onApplicationChanged?.();
        setNotice(verificationNotice(result.providerStatus, result.payment.status));
      })
      .catch((err: unknown) => {
        setActionError(
          err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.',
        );
      })
      .finally(() => setBusy(false));
  }

  return (
    <section className="panel" aria-label="Registration fee">
      <h2>Registration fee</h2>

      <p className="sandbox-note">Chapa Test Mode — no real money is processed.</p>

      {actionError ? (
        <div className="error-notice" role="alert">
          <p>{actionError}</p>
        </div>
      ) : null}
      {notice ? (
        <div className="info-notice" role="status">
          <p>{notice}</p>
        </div>
      ) : null}
      {error && data === null ? <ErrorNotice message={error} onRetry={reload} /> : null}
      {data === null && error === null ? <Loading label="Loading payments…" /> : null}

      {data !== null && fee !== null && showPayAction ? (
        <div className="pay-action">
          <p className="payment-amount tabular">
            {formatAmount(fee.amount, fee.currency)}
          </p>
          <p className="pay-fee-note">
            The fee is configured server-side. You will be redirected to the secure
            Chapa checkout to pay.
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleInitiate}
            disabled={busy}
          >
            {busy ? 'Starting…' : 'Pay registration fee'}
          </button>
        </div>
      ) : null}

      {pending !== null ? (
        <div className="payment-card">
          <p className="payment-amount tabular">
            {formatAmount(pending.amount, pending.currency)}
          </p>
          <p className="payment-meta tabular">
            Payment #{pending.id} · started {formatDate(pending.createdAt)}
          </p>
          {!readOnly ? (
            <div className="btn-row">
              {pending.checkoutUrl ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => openCheckout(pending.checkoutUrl as string)}
                  disabled={busy}
                >
                  Continue to Chapa checkout
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => handleVerify(pending)}
                disabled={busy}
              >
                {busy ? 'Checking…' : 'Check payment status'}
              </button>
            </div>
          ) : null}
          {!readOnly ? (
            <p className="pay-fee-note">
              &quot;Check payment status&quot; asks Chapa directly — returning from the
              checkout alone never confirms a payment.
            </p>
          ) : null}
        </div>
      ) : null}

      {data !== null && payments.length === 0 && !showPayAction ? (
        <p className="panel-empty">No payments recorded yet.</p>
      ) : null}

      {confirmed !== null && status === 'registered' ? (
        <div className="payment-card payment-receipt">
          <p className="payment-amount tabular">
            {formatAmount(confirmed.amount, confirmed.currency)} paid
          </p>
          <p className="payment-meta tabular">
            Transaction {confirmed.txId ?? '—'} · {formatDate(confirmed.confirmedAt)}
          </p>
          <div className="btn-row">
            {/* Persistent receipt — server-verified data (shared route). */}
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => navigate(`#/payment-receipt/${confirmed.id}`)}
            >
              View receipt
            </button>
          </div>
        </div>
      ) : null}

      {data !== null && payments.length > 0 ? (
        <>
          <h3 className="pay-history-title">Payment history</h3>
          <ul className="pay-list">
            {payments.map((payment) => (
              <li key={payment.id} className="pay-row">
                <span className="tabular">
                  #{payment.id} · {formatAmount(payment.amount, payment.currency)}
                </span>
                <span className={`pay-status pay-${payment.status}`}>
                  {PAYMENT_LABELS[payment.status]}
                </span>
                <span className="pay-date tabular">{formatDate(payment.createdAt)}</span>
                <a className="pay-receipt-link" href={`#/payment-receipt/${payment.id}`}>
                  Receipt
                </a>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

/** Human-readable outcome of a backend verification. */
function verificationNotice(providerStatus: string, paymentStatus: PaymentStatus): string {
  if (paymentStatus === 'confirmed') return 'Payment confirmed — your application is registered.';
  if (paymentStatus === 'failed') {
    return 'Chapa reported a failed payment — you can start a new attempt.';
  }
  if (paymentStatus === 'cancelled') {
    return 'The payment was cancelled — you can start a new attempt.';
  }
  if (providerStatus === 'AUTH_NEEDED') {
    return 'Authorization is still required — continue in the Chapa checkout.';
  }
  return 'The payment has not completed yet at Chapa — finish it in the checkout.';
}
