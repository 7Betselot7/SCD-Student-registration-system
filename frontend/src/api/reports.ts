/**
 * Report Management API — registrar-only summary + Excel export.
 * Both endpoints take the same optional filters (status, fromDate, toDate);
 * empty values are omitted so the backend treats them as absent.
 */
import { request, requestBlob, type DownloadedFile } from './client';
import type { ReportFilters, SummaryReport } from '../types';

/** Build `?status=&fromDate=&toDate=` — only non-empty values included. */
function query(filters: ReportFilters): string {
  const params = new URLSearchParams();
  if (filters.status) params.set('status', filters.status);
  if (filters.fromDate) params.set('fromDate', filters.fromDate);
  if (filters.toDate) params.set('toDate', filters.toDate);
  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}

/** GET /api/reports/summary → `{ total, byStatus }` (all 7 keys, zeros ok). */
export function getReportSummary(
  filters: ReportFilters,
  signal?: AbortSignal,
): Promise<SummaryReport> {
  return request<SummaryReport>(`/reports/summary${query(filters)}`, { signal });
}

/**
 * GET /api/reports/applications.xlsx with the current filters.
 * Authenticated blob download (fixed server filename in Content-Disposition).
 */
export function downloadApplicationsReport(filters: ReportFilters): Promise<DownloadedFile> {
  return requestBlob(`/reports/applications.xlsx${query(filters)}`);
}
