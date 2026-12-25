/**
 * Review decision panel — POST /api/applications/:id/review (registrar).
 *
 * Rendered only while the application is `submitted` (the parent checks
 * the status; the backend re-checks and answers 409 otherwise).
 *
 * Rules mirrored from the backend (it stays authoritative):
 * - decision ∈ approve | reject | return
 * - `return` requires a non-empty comment (after trimming)
 * - comment max 2000 characters (after trimming); blank → omitted so the
 *   backend stores NULL
 *
 * Every decision goes through an inline confirmation step stating the
 * consequence; on success the parent refreshes and the panel unmounts with
 * the new status (double-submit is impossible while busy).
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import { reviewApplication } from '../api/review';
import type { Application, ReviewDecision } from '../types';

interface DecisionOption {
  value: ReviewDecision;
  label: string;
  /** Text shown on the form. */
  hint: string;
  /** Confirmation question. */
  confirmQuestion: string;
  confirmButton: string;
}

const DECISIONS: DecisionOption[] = [
  {
    value: 'approve',
    label: 'Approve',
    hint: 'The application proceeds to registration fee payment.',
    confirmQuestion: 'Approve this application? The student can then pay the registration fee.',
    confirmButton: 'Yes, approve',
  },
  {
    value: 'reject',
    label: 'Reject',
    hint: 'Final — the application will not proceed.',
    confirmQuestion: 'Reject this application? This is final and cannot be changed.',
    confirmButton: 'Yes, reject',
  },
  {
    value: 'return',
    label: 'Return for adjustment',
    hint: 'Send it back to the student with a required comment.',
    confirmQuestion:
      'Return this application for adjustment? The student will be asked to edit and resubmit.',
    confirmButton: 'Yes, return for adjustment',
  },
];

const MAX_COMMENT = 2000;

interface ReviewPanelProps {
  applicationId: number;
  /** Success: parent shows a notice and refreshes application + history. */
  onDecided: (application: Application) => void;
  /** 409 (stale/already decided): parent shows the error and refreshes. */
  onStale: (message: string) => void;
}

export default function ReviewPanel({ applicationId, onDecided, onStale }: ReviewPanelProps) {
  const [decision, setDecision] = useState<ReviewDecision | null>(null);
  const [comment, setComment] = useState('');
  const [confirming, setConfirming] = useState<DecisionOption | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const confirmationHeadingRef = useRef<HTMLHeadingElement>(null);
  const reviewButtonRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);

  useEffect(() => {
    if (confirming !== null) {
      confirmationHeadingRef.current?.focus();
    } else if (wasConfirming.current) {
      reviewButtonRef.current?.focus();
    }
    wasConfirming.current = confirming !== null;
  }, [confirming]);

  /** Client-side mirror of the backend's comment rules. */
  function validate(): string | null {
    if (decision === null) return 'Choose a decision first.';
    const trimmed = comment.trim();
    if (decision === 'return' && trimmed.length === 0) {
      return 'A non-empty comment is required when returning an application.';
    }
    if (trimmed.length > MAX_COMMENT) {
      return 'comment must be at most 2000 characters';
    }
    return null;
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const problem = validate();
    if (problem !== null) {
      setError(problem);
      return;
    }
    setError(null);
    setConfirming(DECISIONS.find((option) => option.value === decision) ?? null);
  }

  function handleConfirm(): void {
    if (confirming === null || decision === null || busy) return;
    setBusy(true);
    setError(null);
    reviewApplication(applicationId, decision, comment)
      .then(({ application }) => {
        // Stay busy on purpose: the refreshed status unmounts this panel,
        // so the confirm button cannot fire a second decision.
        onDecided(application);
      })
      .catch((err: unknown) => {
        setBusy(false);
        if (err instanceof ApiError && err.status === 409) {
          // Someone/something else changed the application first.
          setError(null);
          onStale(err.message);
          return;
        }
        setError(
          err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.',
        );
      });
  }

  if (confirming !== null) {
    return (
      <section
        className="panel confirm-panel"
        aria-labelledby={`review-confirm-title-${applicationId}`}
        aria-busy={busy}
      >
        <h2
          id={`review-confirm-title-${applicationId}`}
          ref={confirmationHeadingRef}
          tabIndex={-1}
        >
          Confirm decision
        </h2>
        <p>{confirming.confirmQuestion}</p>
        {comment.trim().length > 0 ? (
          <p className="timeline-comment">{comment.trim()}</p>
        ) : null}
        {error ? (
          <div className="error-notice" role="alert">
            <p>{error}</p>
          </div>
        ) : null}
        {busy ? (
          <p className="field-hint" role="status" aria-live="polite">
            Submitting review decision…
          </p>
        ) : null}
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleConfirm}
            disabled={busy}
          >
            {busy ? 'Submitting…' : confirming.confirmButton}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setConfirming(null)}
            disabled={busy}
          >
            Cancel
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="panel" aria-labelledby={`review-panel-title-${applicationId}`}>
      <h2 id={`review-panel-title-${applicationId}`}>Review decision</h2>

      {error ? (
        <div className="error-notice" role="alert">
          <p>{error}</p>
        </div>
      ) : null}

      <form onSubmit={handleSubmit}>
        <fieldset className="decision-options">
          <legend>Decision</legend>
          {DECISIONS.map((option) => (
            <label key={option.value} className="decision-option">
              <input
                type="radio"
                name="decision"
                value={option.value}
                required
                checked={decision === option.value}
                onChange={() => {
                  setDecision(option.value);
                  setError(null);
                }}
                disabled={busy}
              />
              <span>
                <strong>{option.label}</strong>
                <br />
                <span className="decision-hint">{option.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>

        <div className="field">
          <label htmlFor={`review-comment-${applicationId}`}>Comment</label>
          <textarea
            id={`review-comment-${applicationId}`}
            aria-describedby={`review-comment-hint-${applicationId}`}
            aria-required={decision === 'return'}
            rows={3}
            maxLength={MAX_COMMENT}
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            disabled={busy}
            placeholder="Optional for approve/reject; required for return."
          />
          <p className="field-hint" id={`review-comment-hint-${applicationId}`}>
            Required when returning for adjustment; optional for approve or reject. Up to{' '}
            {MAX_COMMENT} characters.
          </p>
        </div>

        <div className="btn-row">
          <button
            ref={reviewButtonRef}
            type="submit"
            className="btn btn-primary"
            disabled={decision === null || busy}
          >
            Review decision
          </button>
        </div>
      </form>
    </section>
  );
}
