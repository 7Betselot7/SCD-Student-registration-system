/**
 * Payment receipt — GET /api/payments/:paymentId/receipt (shared route).
 *
 * Renders ONLY server-persisted, provider-verified data: the local
 * registration fee, Chapa's verified service fee (when reported), the
 * total charged and the two references kept apart (our merchant
 * reference vs the actual Chapa reference). Nothing is read from the
 * browser's return parameters. A payment that was never verified as
 * SUCCESS shows its real status instead of a confirmed receipt.
 *
 * The Print button uses window.print(); `@media print` rules in
 * index.css strip the app chrome so only the receipt sheet prints.
 */
import { fetchPaymentReceipt } from '../api/payments';
import { useAuth } from '../auth/AuthContext';
import { ErrorNotice, Loading } from '../components/Feedback';
import { useResource } from '../hooks/useResource';
import { formatAmount, formatDate } from '../format';
import { navigate } from '../router';
import type { PaymentReceipt, PaymentStatus } from '../types';

interface PaymentReceiptPageProps {
  paymentId: number;
}

/** Why no confirmed receipt exists — per real payment status. */
const STATUS_NOTICES: Record<PaymentStatus, string> = {
  pending:
    'This payment has not been confirmed yet — a receipt is issued only after Chapa verifies it.',
  failed: 'This payment failed — nothing was charged, so no receipt exists.',
  cancelled: 'This payment was cancelled — no receipt exists.',
  confirmed: '', // unreachable: the confirmed branch renders the receipt
};

export default function PaymentReceiptPage({ paymentId }: PaymentReceiptPageProps) {
  const { user } = useAuth();
  const isRegistrar = user?.role === 'registrar';
  const { data: receipt, error, reload } = useResource((signal) =>
    fetchPaymentReceipt(paymentId, signal).then((result) => result.receipt),
  );

  const backHref =
    receipt !== null
      ? isRegistrar
        ? `#/registrar/applications/${receipt.applicationId}`
        : `#/applications/${receipt.applicationId}`
      : isRegistrar
        ? '#/registrar'
        : '#/applications';

  return (
    <>
      <div className="page-title-row">
        <h1>Payment receipt</h1>
        <div className="title-actions">
          {receipt !== null && receipt.status === 'confirmed' ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => window.print()}
            >
              Print receipt
            </button>
          ) : null}
          <button type="button" className="btn btn-secondary" onClick={() => navigate(backHref)}>
            Back
          </button>
        </div>
      </div>

      <p className="sandbox-note">Chapa Test Mode — no real money is processed.</p>

      {error && receipt === null ? <ErrorNotice message={error} onRetry={reload} /> : null}
      {receipt === null && error === null ? <Loading label="Loading receipt…" /> : null}

      {receipt !== null && receipt.status !== 'confirmed' ? (
        <div className="info-notice" role="status">
          <p>
            Payment #{receipt.paymentId} — <strong>{receipt.status}</strong>.{' '}
            {STATUS_NOTICES[receipt.status]}
          </p>
        </div>
      ) : null}

      {receipt !== null && receipt.status === 'confirmed' ? (
        <ReceiptSheet receipt={receipt} />
      ) : null}
    </>
  );
}

function ReceiptSheet({ receipt }: { receipt: PaymentReceipt }) {
  return (
    <div className="receipt-sheet" aria-label={`Receipt ${receipt.receiptNumber}`}>
      <div className="receipt-head">
        <div>
          <p className="receipt-brand">AASTU — Student registration payment</p>
          <p className="receipt-number tabular">{receipt.receiptNumber}</p>
        </div>
        <span className="pay-status pay-confirmed">Paid</span>
      </div>

      <dl className="receipt-grid">
        <div>
          <dt>Student</dt>
          <dd>{receipt.studentName}</dd>
        </div>
        <div>
          <dt>Program</dt>
          <dd>{receipt.programName}</dd>
        </div>
        <div>
          <dt>Application</dt>
          <dd className="tabular">#{receipt.applicationId}</dd>
        </div>
        <div>
          <dt>Payment</dt>
          <dd className="tabular">#{receipt.paymentId}</dd>
        </div>
        <div>
          <dt>Paid at</dt>
          <dd className="tabular">{formatDate(receipt.paidAt)}</dd>
        </div>
        <div>
          <dt>Method</dt>
          <dd>{receipt.paymentMethod ?? '—'}</dd>
        </div>
      </dl>

      <div className="receipt-lines">
        <div className="receipt-line">
          <span>Registration fee</span>
          <span className="tabular">
            {formatAmount(receipt.registrationFee.amount, receipt.registrationFee.currency)}
          </span>
        </div>
        {receipt.serviceFee !== null ? (
          <div className="receipt-line">
            <span>Chapa service fee</span>
            <span className="tabular">
              {formatAmount(receipt.serviceFee.amount, receipt.serviceFee.currency)}
            </span>
          </div>
        ) : null}
        {receipt.totalCharged !== null ? (
          <div className="receipt-line receipt-total">
            <span>Total charged</span>
            <span className="tabular">
              {formatAmount(receipt.totalCharged.amount, receipt.totalCharged.currency)}
            </span>
          </div>
        ) : null}
      </div>

      <dl className="receipt-grid receipt-refs">
        <div>
          <dt>Merchant reference</dt>
          <dd className="tabular">{receipt.merchantReference ?? '—'}</dd>
        </div>
        <div>
          <dt>Chapa reference</dt>
          <dd className="tabular">{receipt.chapaReference ?? '—'}</dd>
        </div>
        <div>
          <dt>Transaction</dt>
          <dd className="tabular">{receipt.txId ?? '—'}</dd>
        </div>
      </dl>

      <p className="receipt-footnote">
        Receipt generated from the payment record verified against the Chapa API.
      </p>
    </div>
  );
}
