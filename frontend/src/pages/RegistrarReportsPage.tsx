/**
 * Reports (#/registrar/reports) — Report Management component, registrar
 * only (backend answers 403 for students; the route guard keeps them out).
 *
 * - Filters: status + created-from/to dates. Applied live on change via
 *   an explicit reload from the event handler (no sync effect).
 * - Summary: GET /api/reports/summary → `{ total, byStatus }` (all seven
 *   statuses, zeros included). Rendered by the shared StatusTally.
 * - Export: GET /api/reports/applications.xlsx with the SAME filters —
 *   authenticated blob download, fixed server filename.
 *
 * Date filters bound `created_at` (the backend expands date-only values
 * to the full UTC day), so the fields are labelled "Created from/to".
 * Reversed ranges are caught client-side (no request is sent) and the
 * backend's own 400 messages are displayed if a request still fails.
 */
import { useState } from 'react';
import { ApiError } from '../api/client';
import { downloadApplicationsReport, getReportSummary } from '../api/reports';
import { saveBlob } from '../download';
import { ErrorNotice, Loading } from '../components/Feedback';
import { STATUS_LABELS, STATUS_ORDER } from '../components/StatusBadge';
import StatusTally from '../components/StatusTally';
import { useResource } from '../hooks/useResource';
import type { ApplicationStatus, ReportFilters } from '../types';

/** Drop empty values so the query only carries active filters. */
function normalize(filters: ReportFilters): ReportFilters {
  const next: ReportFilters = {};
  if (filters.status) next.status = filters.status;
  if (filters.fromDate) next.fromDate = filters.fromDate;
  if (filters.toDate) next.toDate = filters.toDate;
  return next;
}

export default function RegistrarReportsPage() {
  const [filters, setFilters] = useState<ReportFilters>({});
  const summary = useResource((signal) => getReportSummary(filters, signal));
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const reversed =
    Boolean(filters.fromDate) &&
    Boolean(filters.toDate) &&
    (filters.fromDate as string) > (filters.toDate as string);

  /** Apply a filter change immediately (skip when the range is reversed). */
  function updateFilters(patch: Partial<ReportFilters>): void {
    const next = normalize({ ...filters, ...patch });
    setFilters(next);
    const isReversed =
      Boolean(next.fromDate) && Boolean(next.toDate) && next.fromDate! > next.toDate!;
    if (!isReversed) summary.reload();
  }

  function clearFilters(): void {
    setFilters({});
    setDownloadError(null);
    summary.reload();
  }

  async function handleDownload(): Promise<void> {
    if (reversed || downloading) return;
    setDownloadError(null);
    setDownloading(true);
    try {
      const { blob, filename } = await downloadApplicationsReport(filters);
      saveBlob(blob, filename);
    } catch (err) {
      setDownloadError(
        err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.',
      );
    } finally {
      setDownloading(false);
    }
  }

  const hasFilters = Boolean(filters.status || filters.fromDate || filters.toDate);

  return (
    <>
      <div className="page-title-row">
        <h1>Reports</h1>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void handleDownload()}
          disabled={downloading || reversed}
        >
          {downloading ? 'Preparing…' : 'Download Excel'}
        </button>
      </div>

      <section className="panel report-filters" aria-label="Report filters">
        <h2>Filters</h2>
        <div className="report-filter-row">
          <div className="field">
            <label htmlFor="report-status">Status</label>
            <select
              id="report-status"
              value={filters.status ?? ''}
              onChange={(event) =>
                updateFilters({ status: (event.target.value || undefined) as ApplicationStatus | undefined })
              }
            >
              <option value="">All statuses</option>
              {STATUS_ORDER.map((status) => (
                <option key={status} value={status}>
                  {STATUS_LABELS[status]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="report-from">Created from</label>
            <input
              id="report-from"
              type="date"
              value={filters.fromDate ?? ''}
              onChange={(event) => updateFilters({ fromDate: event.target.value || undefined })}
            />
          </div>
          <div className="field">
            <label htmlFor="report-to">Created to</label>
            <input
              id="report-to"
              type="date"
              value={filters.toDate ?? ''}
              onChange={(event) => updateFilters({ toDate: event.target.value || undefined })}
            />
          </div>
          <div className="report-filter-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={clearFilters}
              disabled={!hasFilters}
            >
              Clear filters
            </button>
          </div>
        </div>
        <p className="field-hint">Dates match the application creation date (UTC).</p>
        {reversed ? (
          <div className="error-notice" role="alert">
            <p>fromDate must not be after toDate.</p>
          </div>
        ) : null}
      </section>

      <section aria-label="Status summary">
        <h2>Status summary</h2>
        {downloadError ? <ErrorNotice message={downloadError} /> : null}
        {summary.error ? <ErrorNotice message={summary.error} onRetry={summary.reload} /> : null}
        {summary.error === null && summary.data === null ? (
          <Loading label="Loading summary…" />
        ) : null}
        {summary.error === null && summary.data !== null ? (
          <StatusTally counts={summary.data.byStatus} total={summary.data.total} />
        ) : null}
        {summary.data !== null && summary.data.total === 0 && summary.error === null ? (
          <p className="panel-empty">No applications match the current filters.</p>
        ) : null}
      </section>
    </>
  );
}
