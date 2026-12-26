/**
 * Review queue — registrar home (#/registrar).
 *
 * GET /api/applications returns EVERY application for registrars (newest
 * first, including drafts). The API has no filter/pagination parameters,
 * so filtering is client-side: the status tally shows counts derived from
 * the loaded list and doubles as the filter control. Default filter is
 * `submitted` (awaiting review).
 */
import { useState } from 'react';
import { listApplications } from '../api/applications';
import { EmptyState, ErrorNotice, Loading } from '../components/Feedback';
import StatusBadge from '../components/StatusBadge';
import StatusTally from '../components/StatusTally';
import { useResource } from '../hooks/useResource';
import { formatDate } from '../format';
import type { Application, ApplicationStatus } from '../types';

/** Count rows per status (all seven keys, zeros included). */
function countByStatus(applications: Application[]): Record<ApplicationStatus, number> {
  const counts: Record<ApplicationStatus, number> = {
    draft: 0,
    submitted: 0,
    needs_adjustment: 0,
    approved: 0,
    rejected: 0,
    payment_pending: 0,
    registered: 0,
  };
  for (const application of applications) {
    counts[application.status] += 1;
  }
  return counts;
}

export default function RegistrarQueuePage() {
  const { data, error, reload } = useResource(async (signal) => {
    const result = await listApplications(signal);
    return result.applications;
  });
  const [filter, setFilter] = useState<ApplicationStatus | null>('submitted');

  const applications = data ?? [];
  const counts = countByStatus(applications);
  const visible = filter === null ? applications : applications.filter((row) => row.status === filter);

  return (
    <>
      <div className="page-title-row">
        <h1>Review queue</h1>
        <button type="button" className="btn btn-secondary" onClick={reload}>
          Refresh
        </button>
      </div>

      {data !== null ? <StatusTally counts={counts} total={applications.length} active={filter} onSelect={setFilter} /> : null}

      {error && data === null ? <ErrorNotice message={error} onRetry={reload} /> : null}
      {data === null && error === null ? <Loading label="Loading applications…" /> : null}

      {data !== null && applications.length === 0 ? (
        <EmptyState
          title="No applications yet"
          hint="Applications appear here as soon as students submit them."
        />
      ) : null}

      {data !== null && applications.length > 0 && visible.length === 0 ? (
        <EmptyState
          title="No applications with this status"
          action={
            <button type="button" className="btn btn-secondary" onClick={() => setFilter(null)}>
              Show all applications
            </button>
          }
        />
      ) : null}

      {error && data !== null ? <ErrorNotice message={error} onRetry={reload} /> : null}

      {visible.length > 0 ? (
        <ul className="ledger">
          {visible.map((application) => (
            <li key={application.id} className="ledger-row">
              <a className="ledger-title" href={`#/registrar/applications/${application.id}`}>
                {application.program_name}
              </a>
              <StatusBadge status={application.status} />
              <span className="ledger-student tabular">Student #{application.student_id}</span>
              <span className="ledger-date tabular">
                {application.submitted_at !== null
                  ? `Submitted ${formatDate(application.submitted_at)}`
                  : `Updated ${formatDate(application.updated_at)}`}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
