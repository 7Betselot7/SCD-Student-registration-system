/**
 * Workflow progress rail — the real sequence of the registration
 * workflow (Draft → Submitted → Review → Approved → Registered).
 * Side outcomes (adjustment, rejection) are carried by the status stamp
 * and the state notices, not by fake extra steps.
 */
import type { ApplicationStatus } from '../types';

const STEPS = ['Draft', 'Submitted', 'Review', 'Approved', 'Registered'] as const;

/** Index of the step the application currently sits on. */
const CURRENT_STEP: Record<ApplicationStatus, number> = {
  draft: 0,
  submitted: 2,
  needs_adjustment: 2,
  approved: 3,
  payment_pending: 4,
  registered: 4,
  rejected: 2,
};

interface StatusProgressProps {
  status: ApplicationStatus;
}

export default function StatusProgress({ status }: StatusProgressProps) {
  const current = CURRENT_STEP[status];

  return (
    <ol className="progress-rail" aria-label={`Progress: ${STEPS[current]}`}>
      {STEPS.map((label, index) => {
        const state =
          index < current || status === 'registered'
            ? 'done'
            : index === current
              ? 'current'
              : 'upcoming';
        return (
          <li key={label} className={state} aria-current={state === 'current' ? 'step' : undefined}>
            {label}
          </li>
        );
      })}
    </ol>
  );
}
