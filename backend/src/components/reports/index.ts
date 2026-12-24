/**
 * Report Management Component — public API (the component's "ball" interface).
 * Other components import ONLY from this file (ARCHITECTURE §5).
 *
 * Provided interface:
 *   - reportsRouter      : GET /api/reports/applications.xlsx, GET /api/reports/summary
 *   - getRows(query)     : filtered rows through the Applications read port
 *   - getSummary(query)  : counts by status (all seven statuses, zeros included)
 *   - getWorkbook(query) : .xlsx buffer for the export endpoint
 *
 * Required interfaces (sockets): o-Auth (authenticate, requireRole),
 * o-Applications (getReportRows). Reports owns no table and publishes no
 * events.
 */
export { reportsRouter } from './routes';
export { getRows, getSummary, getWorkbook } from './service';
export { REPORTABLE_STATUSES } from './types';
export type { ReportQuery, SummaryByStatus, SummaryReport } from './types';
export { REPORT_HEADERS, buildApplicationsWorkbook } from './excel';
