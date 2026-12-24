/**
 * Application detail — GET /api/applications/:id, in-place editing of
 * program_name (draft | needs_adjustment only; backend enforces 409),
 * the workflow progress rail, status-specific notices, submit/resubmit
 * actions with inline confirmation, the status-history timeline and the
 * documents panel.
 *
 * Payments and notifications link in from later phases. Every transition
 * is a backend call; this screen only presents allowed actions for the
 * current status and refreshes from the server afterwards.
 */
import { useState } from 'react';
import {
  getApplication,
  getHistory,
  resubmitApplication,
  submitApplication,
  updateApplication,
} from '../api/applications';
import { ApiError } from '../api/client';
import ApplicationForm from '../components/ApplicationForm';
import DocumentPanel from '../components/DocumentPanel';
import { ErrorNotice, Loading } from '../components/Feedback';
import HistoryTimeline from '../components/HistoryTimeline';
import PaymentPanel from '../components/PaymentPanel';
import StatusBadge from '../components/StatusBadge';
import StatusProgress from '../components/StatusProgress';
import { useResource } from '../hooks/useResource';
import { formatDate } from '../format';
import { latestComment } from '../history';
import { PROFILE_FIELD_LABELS } from './ProfilePage';

interface ApplicationDetailPageProps {
  id: number;
}

/** Human sentence for one submission-gate readiness key. */
function describeMissing(key: string): string {
  if (key === 'national_id_document') {
    return 'Upload an active National ID in the Documents panel.';
  }
  if (key === 'education_certificate_document') {
    return 'Upload an education certificate in the Documents panel.';
  }
  if (key === 'program_name') {
    return 'Select a verified program (use “Edit program name”).';
  }
  if (key === 'profile_image') {
    return 'Upload a profile image (Profile page) — it is required.';
  }
  const label = PROFILE_FIELD_LABELS[key];
  return label !== undefined
    ? `Complete your profile: ${label}.`
    : `Missing required information: ${key}.`;
}

export default function ApplicationDetailPage({ id }: ApplicationDetailPageProps) {
  const { data: application, error, reload } = useResource(async (signal) => {
    const result = await getApplication(id, signal);
    return result.application;
  });
  const history = useResource(async (signal) => {
    const result = await getHistory(id, signal);
    return result.history;
  });
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState<'submit' | 'resubmit' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** Stage 1 gate detail: readiness keys from a 409 response. */
  const [missing, setMissing] = useState<string[] | null>(null);
  const [acting, setActing] = useState(false);

  const status = application?.status;
  const editable = status === 'draft' || status === 'needs_adjustment';

  async function handleUpdate(programName: string): Promise<void> {
    await updateApplication(id, programName);
    setEditing(false);
    setMissing(null);
    reload();
    history.reload();
  }

  async function handleTransition(kind: 'submit' | 'resubmit'): Promise<void> {
    setActing(true);
    setActionError(null);
    setMissing(null);
    try {
      if (kind === 'submit') await submitApplication(id);
      else await resubmitApplication(id);
      setConfirming(null);
      setEditing(false);
      reload();
      history.reload();
    } catch (err) {
      // A gate 409 carries `missing` readiness keys — show them as an
      // actionable checklist in addition to the server message.
      if (err instanceof ApiError && err.missing !== undefined && err.missing.length > 0) {
        setActionError(err.message);
        setMissing(err.missing);
      } else {
        setActionError(
          err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.',
        );
      }
      setConfirming(null);
    } finally {
      setActing(false);
    }
  }

  if (application === null && error === null) {
    return <Loading label="Loading application…" />;
  }

  if (application === null) {
    return (
      <>
        <p className="back-link">
          <a href="#/applications">← Back to applications</a>
        </p>
        <ErrorNotice message={error ?? 'Application not found.'} onRetry={reload} />
      </>
    );
  }

  const entries = history.data ?? [];
  const returnComment = latestComment(entries, 'return');
  const rejectComment = latestComment(entries, 'reject');

  return (
    <>
      <p className="back-link">
        <a href="#/applications">← Back to applications</a>
      </p>

      <header className="detail-header">
        <div className="page-title-row">
          <h1>{application.program_name}</h1>
          <StatusBadge status={application.status} />
        </div>
        <p className="detail-meta tabular">
          Created {formatDate(application.created_at)}
          {application.submitted_at ? <> · Submitted {formatDate(application.submitted_at)}</> : null}
          {' · '}Updated {formatDate(application.updated_at)}
        </p>
      </header>

      <StatusProgress status={application.status} />

      {status === 'submitted' ? (
        <p className="info-notice" role="status">
          Awaiting registrar review.
        </p>
      ) : null}
      {status === 'needs_adjustment' ? (
        <div className="info-notice" role="status">
          <strong>Adjustment requested.</strong>
          {returnComment ? <> {returnComment}</> : null} Make your changes, then resubmit.
        </div>
      ) : null}
      {status === 'approved' ? (
        <p className="success-notice" role="status">
          Approved — the registration fee can now be paid.
        </p>
      ) : null}
      {status === 'rejected' ? (
        <div className="error-notice" role="alert">
          <p>
            <strong>Rejected.</strong> This application will not proceed.
            {rejectComment ? <> {rejectComment}</> : null}
          </p>
        </div>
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

      {actionError ? <ErrorNotice message={actionError} /> : null}
      {missing !== null && missing.length > 0 ? (
        <div className="error-notice" role="alert">
          <p>
            <strong>Not ready to submit yet.</strong> Finish these first:
          </p>
          <ul className="missing-list">
            {missing.map((key) => (
              <li key={key}>{describeMissing(key)}</li>
            ))}
          </ul>
          {missing.some((key) => PROFILE_FIELD_LABELS[key] !== undefined) ? (
            <p>
              <a href="#/profile">Complete your profile →</a>
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="detail-grid">
        <div className="detail-main">
          {editable && !editing && confirming === null ? (
            <div className="btn-row">
              <button type="button" className="btn btn-secondary" onClick={() => setEditing(true)}>
                Edit program name
              </button>
              {status === 'draft' ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setConfirming('submit')}
                >
                  Submit for review
                </button>
              ) : null}
              {status === 'needs_adjustment' ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setConfirming('resubmit')}
                >
                  Resubmit for review
                </button>
              ) : null}
            </div>
          ) : null}

          {confirming !== null ? (
            <section className="panel confirm-panel" aria-label="Confirm submission">
              <h2>
                {confirming === 'submit' ? 'Submit for review?' : 'Resubmit for review?'}
              </h2>
              <p>
                {confirming === 'submit'
                  ? 'The registrar will review this application. You can only edit it again if it is returned for adjustment.'
                  : 'Your changes will be sent back to the registrar for another review.'}
              </p>
              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleTransition(confirming)}
                  disabled={acting}
                >
                  {acting ? 'Submitting…' : 'Yes, submit'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setConfirming(null)}
                  disabled={acting}
                >
                  Cancel
                </button>
              </div>
            </section>
          ) : null}

          {editable && editing && confirming === null ? (
            <section className="panel" aria-label="Edit program name">
              <h2>Edit program name</h2>
              <ApplicationForm
                initialValue={application.program_name}
                submitLabel="Save changes"
                onSubmit={handleUpdate}
                onCancel={() => setEditing(false)}
              />
            </section>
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
          <DocumentPanel applicationId={id} canUpload={editable} />
          {status === 'approved' || status === 'payment_pending' || status === 'registered' ? (
            <PaymentPanel
              applicationId={id}
              status={status}
              onApplicationChanged={() => {
                reload();
                history.reload();
              }}
            />
          ) : null}
        </aside>
      </div>
    </>
  );
}
