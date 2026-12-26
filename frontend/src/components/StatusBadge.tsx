/** Status label shared by every status display (single source of copy). */
import type { ApplicationStatus } from '../types';

export const STATUS_LABELS: Record<ApplicationStatus, string> = {
  draft: 'Draft',
  submitted: 'Submitted',
  needs_adjustment: 'Needs adjustment',
  approved: 'Approved',
  rejected: 'Rejected',
  payment_pending: 'Payment pending',
  registered: 'Registered',
};

/** Canonical display order for status lists, tallies and filters. */
export const STATUS_ORDER: ApplicationStatus[] = [
  'draft',
  'submitted',
  'needs_adjustment',
  'approved',
  'rejected',
  'payment_pending',
  'registered',
];

/** Outlined status "stamp" — the signature element of the dossier design. */
export default function StatusBadge({ status }: { status: ApplicationStatus }) {
  return (
    <span className="stamp" data-status={status}>
      {STATUS_LABELS[status]}
    </span>
  );
}
