/**
 * Registrar application review (#/registrar/applications/:id).
 *
 * Read-only view of one application for registrars: status, progress rail,
 * status notices, the review decision panel (only while `submitted`),
 * status history, documents (list/download — no upload) and payment
 * history (read-only — no pay/simulate controls).
 *
 * Data loads are independent (application + history in parallel; documents
 * and payments own their fetches inside their panels). Every mutation goes
 * through the backend; this screen only presents what the current status
 * allows.
 */
import { useState } from 'react';
import { getApplication, getHistory } from '../api/applications';
import DocumentPanel from '../components/DocumentPanel';
import { ErrorNotice, Loading, Notice } from '../components/Feedback';
import HistoryTimeline from '../components/HistoryTimeline';
import PaymentPanel from '../components/PaymentPanel';
import ReviewPanel from '../components/ReviewPanel';
import StatusBadge from '../components/StatusBadge';
import StatusProgress from '../components/StatusProgress';
import { useResource } from '../hooks/useResource';
import { formatDate } from '../format';
import { latestComment } from '../history';
import type { Application } from '../types';

interface RegistrarApplicationDetailPageProps {
  id: number;
}

const DECISION_NOTICES: Partial<Record<Application['status'], string>> = {
  approved: 'Application approved.',
  rejected: 'Application rejected.',
  needs_adjustment: 'Application returned for adjustment.',
};

export default function RegistrarApplicationDetailPage({
  id,
}: RegistrarApplicationDetailPageProps) {
  const { data: application, error, reload } = useResource(async (signal) => {
    const result = await getApplication(id, signal);
    return result.application;
  });
  const history = useResource(async (signal) => {
    const result = await getHistory(id, signal);
    return result.history;
  });
  const [decisionNotice, setDecisionNotice] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState<string | null>(null);

  function refreshAll(): void {
    reload();
    history.reload();
  }

  /** Success path: show the outcome notice, then refresh from the server. */
  function handleDecided(decided: Application): void {
    setConflictError(null);
    setDecisionNotice(DECISION_NOTICES[decided.status] ?? 'Decision recorded.');
    refreshAll();
  }

  /** 409: another decision landed first — surface it and show current state. */
  function handleStale(message: string): void {
    setDecisionNotice(null);
    setConflictError(message);
    refreshAll();
  }

  if (application === null && error === null) {
    return <Loading label="Loading application…" />;
  }

  if (application === null) {
    return (
      <>
        <p className="back-link">
          <a href="#/registrar">← Back to review queue</a>
        </p>
        <ErrorNotice message={error ?? 'Application not found.'} onRetry={reload} />
      </>
    );
  }

  const status = application.status;
  const entries = history.data ?? [];
  const returnComment = latestComment(entries, 'return');
  const rejectComment = latestComment(entries, 'reject');

  return (
    <>
      <p className="back-link">
        <a href="#/registrar">← Back to review queue</a>
      </p>

      <header className="detail-header">
        <div className="page-title-row">
          <h1>{application.program_name}</h1>
          <StatusBadge status={application.status} />
        </div>
        <p className="detail-meta tabular">
          Student #{application.student_id}
          {' · '}Created {formatDate(application.created_at)}
          {application.submitted_at ? <> · Submitted {formatDate(application.submitted_at)}</> : null}
          {' · '}Updated {formatDate(application.updated_at)}
        </p>
      </header>

      <StatusProgress status={application.status} />

      {status === 'draft' ? (
        <p className="info-notice" role="status">
          Draft — not yet submitted for review.
        </p>
      ) : null}
      {status === 'submitted' ? (
        <p className="info-notice" role="status">
          Awaiting your review.
        </p>
      ) : null}
      {status === 'needs_adjustment' ? (
        <div className="info-notice" role="status">
          <strong>Returned for adjustment</strong> — awaiting student resubmission.
          {returnComment ? <> {returnComment}</> : null}
        </div>
      ) : null}
      {status === 'approved' ? (
        <p className="success-notice" role="status">
          Approved — awaiting student payment.
        </p>
      ) : null}
      {status === 'payment_pending' ? (
        <p className="info-notice" role="status">
          Payment in progress.
        </p>
      ) : null}
      {status === 'registered' ? (
        <p className="success-notice" role="status">
          Registration complete.
        </p>
      ) : null}
      {status === 'rejected' ? (
        <div className="error-notice" role="alert">
          <p>
            <strong>Rejected — final.</strong>
            {rejectComment ? <> {rejectComment}</> : null}
          </p>
        </div>
      ) : null}

      {decisionNotice ? <Notice message={decisionNotice} tone="success" /> : null}
      {conflictError ? <ErrorNotice message={conflictError} /> : null}

      <div className="detail-grid">
        <div className="detail-main">
          {status === 'submitted' ? (
            <ReviewPanel applicationId={id} onDecided={handleDecided} onStale={handleStale} />
          ) : null}

          <section className="panel" aria-label="Status history">
            <h2>Status history</h2>
            {history.error && history.data === null ? (
              <ErrorNotice message={history.error} onRetry={history.reload} />
            ) : null}
            {history.data === null && history.error === null ? (
              <Loading label="Loading history…" />
            ) : null}
            {history.data !== null && history.data.length === 0 ? (
              <p className="panel-empty">No history recorded yet.</p>
            ) : null}
            {history.data !== null && history.data.length > 0 ? (
              <HistoryTimeline entries={history.data} />
            ) : null}
          </section>
        </div>

        <aside className="detail-side">
          <DocumentPanel applicationId={id} canUpload={false} />
          {status === 'approved' || status === 'payment_pending' || status === 'registered' ? (
            <PaymentPanel applicationId={id} status={status} readOnly />
          ) : null}
        </aside>
      </div>
    </>
  );
}
