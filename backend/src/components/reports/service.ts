/**
 * Report Management Component — service (provided-interface logic).
 *
 * Required interfaces consumed here (ARCHITECTURE §2.7):
 *   - o-Applications: `getReportRows(filters)` — the ONLY source of report
 *     rows; Applications owns ALL filter validation and date-range semantics
 *     (status enum, date format, fromDate <= toDate, date-only → full UTC
 *     day expansion). This component must not duplicate any of it.
 *   - o-Auth: enforced at the routes layer (`authenticate` + `requireRole`).
 *
 * No SQL, no EventBus, no owned table.
 */
import {
  getReportRows,
  type ApplicationRow,
  type ApplicationStatus,
  type ReportFilters,
} from '../applications';
import { buildApplicationsWorkbook } from './excel';
import { REPORTABLE_STATUSES, type ReportQuery, type SummaryReport } from './types';

/**
 * Transport-level query → port filters.
 * The `status` string is cast only for TypeScript typing; validation of the
 * enum, the date formats and the range happens inside `getReportRows`.
 * (Empty-string params were already dropped by the routes layer.)
 */
function toFilters(query: ReportQuery): ReportFilters {
  return {
    status: query.status as ApplicationStatus | undefined,
    fromDate: query.fromDate,
    toDate: query.toDate,
  };
}

/** Filtered report rows — straight through to the Applications read port. */
export async function getRows(query: ReportQuery): Promise<ApplicationRow[]> {
  return getReportRows(toFilters(query));
}

/**
 * Counts by status over the same filters.
 * `byStatus` always contains all seven persistent statuses (zeros included)
 * and `total` is the sum of those seven counts — equal to `rows.length`.
 */
export async function getSummary(query: ReportQuery): Promise<SummaryReport> {
  const rows = await getRows(query);

  const byStatus = {} as SummaryReport['byStatus'];
  for (const status of REPORTABLE_STATUSES) {
    byStatus[status] = 0;
  }
  for (const row of rows) {
    byStatus[row.status] += 1;
  }

  const total = REPORTABLE_STATUSES.reduce(
    (sum, status) => sum + byStatus[status],
    0,
  );
  return { total, byStatus };
}

/** Filtered Excel export — rows from the port, workbook from excel.ts. */
export async function getWorkbook(query: ReportQuery): Promise<Buffer> {
  return buildApplicationsWorkbook(await getRows(query));
}
