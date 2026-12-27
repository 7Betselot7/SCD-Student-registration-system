/**
 * Chapa return page — the browser landed back from the hosted checkout.
 *
 * The return URL is UNTRUSTED: this page never interprets query parameters
 * as a payment result. It immediately asks the backend to verify the
 * payment against the Chapa API (`POST /api/payments/:id/verify`) and
 * renders the authoritative outcome:
 *
 *   confirmed  → receipt + link to the registered application
 *   failed /
 *   cancelled  → verified terminal failure + link back (retry lives in
 *                the payment panel, only after this verification)
 *   pending    → AUTH_NEEDED offers "Continue authorization" (reopens the
 *                same checkout attempt); otherwise the panel's
 *                "Check payment status" applies later
 *   error      → message + link back (verification can be repeated)
 */
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import { verifyPayment, type VerifyResult } from '../api/payments';
import { ErrorNotice, Loading } from '../components/Feedback';
import { formatAmount } from '../format';
import { navigate } from '../router';

interface PaymentReturnPageProps {
  paymentId: number;
}

export default function PaymentReturnPage({ paymentId }: PaymentReturnPageProps) {
  const [result, setResult] = useState<VerifyResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // StrictMode double-mounts effects in dev: verify once per attempt.
  const startedRef = useRef(-1);

  useEffect(() => {
    if (startedRef.current === attempt) return;
    startedRef.current = attempt;
    let cancelled = false;

    verifyPayment(paymentId)
      .then((value) => {
        if (!cancelled) {
          setResult(value);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(
            err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.',
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [paymentId, attempt]);

  const applicationId = result?.application.id;

  return (
    <div className="panel payment-return" aria-label="Payment status">
      <h2>Payment status</h2>
      <p className="sandbox-note">Chapa Test Mode — no real money is processed.</p>

      {result === null && error === null ? (
        <Loading label="Verifying your payment with Chapa…" />
      ) : null}

      {error !== null ? (
        <>
          <ErrorNotice message={error} onRetry={() => setAttempt((value) => value + 1)} />
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => navigate('#/applications')}
            >
              Back to my applications
            </button>
          </div>
        </>
      ) : null}

      {result !== null ? <Outcome result={result} applicationId={applicationId} /> : null}
    </div>
  );
}

function Outcome({
  result,
  applicationId,
}: {
  result: VerifyResult;
  applicationId: number | undefined;
}) {
  const { payment, providerStatus } = result;
  const applicationLink =
    applicationId !== undefined ? `#/applications/${applicationId}` : '#/applications';

  if (payment.status === 'confirmed') {
    return (
      <div className="payment-card payment-receipt">
        <p className="payment-amount tabular">
          {formatAmount(payment.amount, payment.currency)} paid
        </p>
        <p className="payment-meta tabular">
          Transaction {payment.txId ?? '—'} — your application is registered.
        </p>
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => navigate(applicationLink)}
          >
            Go to my application
          </button>
          {/* Persistent receipt — server-verified data only (no redirect). */}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => navigate(`#/payment-receipt/${payment.id}`)}
          >
            View receipt
          </button>
        </div>
      </div>
    );
  }

  if (payment.status === 'failed' || payment.status === 'cancelled') {
    return (
      <>
        <div className="error-notice" role="alert">
          <p>
            {payment.status === 'failed'
              ? 'Chapa reported a failed payment.'
              : 'The payment was cancelled.'}{' '}
            Nothing was charged — you can start a new attempt from your application.
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => navigate(applicationLink)}
          >
            Go to my application
          </button>
        </div>
      </>
    );
  }

  // Still pending at the provider (PENDING / AUTH_NEEDED / NOT_FOUND / …).
  return (
    <>
      <div className="info-notice" role="status">
        <p>
          {providerStatus === 'AUTH_NEEDED'
            ? 'Authorization is still required to complete the payment.'
            : 'The payment has not completed yet at Chapa.'}{' '}
          Your application stays in payment pending until Chapa confirms it.
        </p>
      </div>
      <div className="btn-row">
        {providerStatus === 'AUTH_NEEDED' && payment.checkoutUrl ? (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              window.location.href = payment.checkoutUrl as string;
            }}
          >
            Continue authorization
          </button>
        ) : null}
        <button
          type="button"
          className={providerStatus === 'AUTH_NEEDED' ? 'btn btn-secondary' : 'btn btn-primary'}
          onClick={() => navigate(applicationLink)}
        >
          Go to my application
        </button>
      </div>
    </>
  );
}
