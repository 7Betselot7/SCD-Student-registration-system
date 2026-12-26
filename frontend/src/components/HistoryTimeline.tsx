/**
 * Status-history timeline — renders GET /api/applications/:id/history
 * rows (oldest first) as a vertical ledger with the registrar's comment
 * highlighted. Action labels are presentation copy only.
 */
import { useAuth } from '../auth/AuthContext';
import { formatDate } from '../format';
import type { StatusHistoryEntry } from '../types';

const ACTION_LABELS: Record<string, string> = {
  create: 'Application created',
  submit: 'Submitted for review',
  approve: 'Approved',
  reject: 'Rejected',
  return: 'Returned for adjustment',
  resubmit: 'Resubmitted for review',
  payment_initiated: 'Payment initiated',
  payment_confirmed: 'Payment confirmed',
  payment_failed: 'Payment failed',
};

function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

/** Actions performed by the applicant (owner) side of the workflow. */
const STUDENT_ACTIONS = new Set([
  'create',
  'submit',
  'resubmit',
  'payment_initiated',
  'payment_confirmed',
  'payment_failed',
]);

/** Actions performed by a registrar. */
const REGISTRAR_ACTIONS = new Set(['approve', 'reject', 'return']);

interface HistoryTimelineProps {
  entries: StatusHistoryEntry[];
}

export default function HistoryTimeline({ entries }: HistoryTimelineProps) {
  const { user } = useAuth();

  return (
    <ol className="timeline">
      {entries.map((entry) => {
        const isSelf = user !== null && entry.actor_id === user.id;
        // Role-aware labels: the student sees "You"/"Registrar" as before;
        // a registrar sees "You"/"Registrar" for decisions and "Student"
        // for applicant actions (Task 12).
        let actor: string;
        if (entry.actor_id === null) actor = 'System';
        else if (isSelf) actor = 'You';
        else if (STUDENT_ACTIONS.has(entry.action)) actor = 'Student';
        else if (REGISTRAR_ACTIONS.has(entry.action)) actor = 'Registrar';
        else actor = 'User';
        return (
          <li key={entry.id}>
            <p className="timeline-title">{actionLabel(entry.action)}</p>
            <p className="timeline-meta tabular">
              {formatDate(entry.created_at)} · {actor}
            </p>
            {entry.comment ? (
              <p className="timeline-comment">{entry.comment}</p>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
