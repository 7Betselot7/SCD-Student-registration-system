/**
 * Application list — GET /api/applications (own rows, newest first)
 * plus the "New application" create form (POST /api/applications).
 */
import { useState } from 'react';
import { createApplication, listApplications } from '../api/applications';
import ApplicationForm from '../components/ApplicationForm';
import { EmptyState, ErrorNotice, Loading } from '../components/Feedback';
import StatusBadge from '../components/StatusBadge';
import { useResource } from '../hooks/useResource';
import { formatDate } from '../format';
import { navigate } from '../router';
import type { Application } from '../types';

export default function ApplicationsPage() {
  const { data, error, reload } = useResource(async (signal) => {
    const result = await listApplications(signal);
    return result.applications;
  });
  const [creating, setCreating] = useState(false);

  async function handleCreate(programName: string): Promise<void> {
    const { application } = await createApplication(programName);
    navigate(`#/applications/${application.id}`);
  }

  return (
    <>
      <div className="page-title-row">
        <h1>Your applications</h1>
        {!creating ? (
          <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
            New application
          </button>
        ) : null}
      </div>

      {creating ? (
        <section className="panel create-panel" aria-label="New application">
          <h2>New application</h2>
          <ApplicationForm
            submitLabel="Create draft"
            onSubmit={handleCreate}
            onCancel={() => setCreating(false)}
          />
        </section>
      ) : null}

      {error && data === null ? (
        <ErrorNotice message={error} onRetry={reload} />
      ) : null}
      {data === null && error === null ? <Loading label="Loading applications…" /> : null}

      {data !== null && data.length === 0 && !creating ? (
        <EmptyState
          title="No applications yet"
          hint="Create a draft, add your supporting documents, then submit it for review."
          action={
            <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
              Start an application
            </button>
          }
        />
      ) : null}

      {data !== null && data.length > 0 ? (
        <>
          {error ? <ErrorNotice message={error} onRetry={reload} /> : null}
          <ul className="ledger">
            {data.map((application: Application) => (
              <li key={application.id} className="ledger-row">
                <a className="ledger-title" href={`#/applications/${application.id}`}>
                  {application.program_name}
                </a>
                <StatusBadge status={application.status} />
                <span className="ledger-date tabular">
                  Updated {formatDate(application.updated_at)}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}
